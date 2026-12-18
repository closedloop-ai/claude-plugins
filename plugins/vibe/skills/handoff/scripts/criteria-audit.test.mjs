import { assertPolicyAdvisory } from "../../vibe/scripts/policy-refusal-guard-test-support.mjs";
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { auditProblems, matrixProblems, memberCriteria, ticketCriteria } from "./criteria-audit.mjs";
import { EvidenceAt } from "./criterion-surface.mjs";
import { markLine, NAMES_DESKTOP, NEEDS_APP_RUN, NO_SURFACE_FIXTURES, PROOF_TEST, proofFolder, testRow, TICKET, UNREAD } from "./criteria-test-fixture.mjs";
import { bindProviderInProcess } from "../../vibe/scripts/test-fixtures.mjs";

// These read live tracker tickets, so they run bound to the ClosedLoop provider (spawned scripts inherit it).
bindProviderInProcess(after);

const SCRIPT = fileURLToPath(new URL("./criteria-audit.mjs", import.meta.url));

test("the audit flushes a report larger than 64 KiB to a pipe", t => {
  const root = mkdtempSync(path.join(tmpdir(), "criteria-audit-pipe-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", root]);
  const ticket = path.join(root, "ticket.md");
  const audit = path.join(root, "audit.md");
  const matrix = path.join(root, "matrix.json");
  const reason = "x".repeat(90_000);
  writeFileSync(ticket, "- Acceptance criteria:\n  - [ ] Rows reorder\n");
  writeFileSync(audit, `| AC-1 | PARTIAL | script | ${reason} |\n`);
  writeFileSync(matrix, JSON.stringify({
    surfaces: ["web"], inputs: ["*"], flags: [],
    rows: [{ criterion: "AC-1", surface: "web", input: "*", evidence: "not input-driven: unit test" }],
  }));
  const run = spawnSync(process.execPath, [SCRIPT, "--worktree", root, "--ticket", ticket, "--audit", audit, "--matrix", matrix],
    { encoding: "utf8", env: { ...process.env, FLEET_HOME: root } });
  assert.equal(run.status, 0, run.error?.message ?? run.stderr.slice(0, 200));
  assert.ok(Buffer.byteLength(run.stdout) > 65_536);
  const report = JSON.parse(run.stdout);
  assert.equal(report.ok, false);
  assert.deepEqual(report.criteria, ["AC-1"]);
  assert.ok(report.problems.some(problem => problem.includes(reason)));
  // A small pipe on Darwin exposes this at runtime. The source assertion also proves the revert on Linux.
  assert.doesNotMatch(readFileSync(SCRIPT, "utf8"), /\bprocess\.exit\s*\(/);
});

test("criteria are the ticket's acceptance checklist, numbered in order", () => {
  assert.deepEqual(ticketCriteria(TICKET), [
    { id: "AC-1", text: "A row can be dragged with the pointer" },
    { id: "AC-2", text: "A row too deep to move is refused silently" },
  ]);
});

test("the audit must cover every criterion as MET without commit identity", () => {
  const criteria = ticketCriteria(TICKET);
  const audit = (verdict2) => `| Criterion | Verdict | Type | Ref |\n|---|---|---|---|\n| AC-1 | MET | script | pnpm test:lanes |\n${verdict2 ? `| AC-2 | ${verdict2} | screenshot | shows a toast |\n` : ""}`;
  assert.deepEqual(auditProblems(audit("MET"), criteria), []);
  assert.deepEqual(auditProblems(audit("PARTIAL"), criteria), ["AC-2: PARTIAL (shows a toast)"]);
  assert.deepEqual(auditProblems(audit(null), criteria), ["AC-2: not audited"]);
});

test("every criterion x surface x input x flag cell needs evidence, and flag-off cells need parity proof or a ruling", () => {
  const criteria = ticketCriteria(TICKET).slice(0, 1);
  const base = { surfaces: ["web", "desktop"], inputs: ["pointer", "keyboard"], flags: ["on", "off"] };
  const rows = [];
  for (const surface of base.surfaces) {
    for (const input of base.inputs) {
      rows.push({ criterion: "AC-1", surface, input, flag: "on", evidence: `${surface} ${input} spec` });
    }
    rows.push({ criterion: "AC-1", surface, input: "*", flag: "off", evidence: "not input-driven: the surface is unchanged with the flag off" });
  }
  assert.deepEqual(matrixProblems({ ...base, rows }, criteria), []);
  const desktopPointerMissing = rows.filter((row) => !(row.surface === "desktop" && row.input === "pointer" && row.flag === "on"));
  assert.deepEqual(matrixProblems({ ...base, rows: desktopPointerMissing }, criteria), ["AC-1: 1 missing matrix cell: desktop x pointer x flag on"]);
  const offAsserted = rows.map((row) => (row.flag === "off" && row.surface === "web" ? { ...row, input: "pointer", evidence: "looks the same" } : row));
  assert.ok(matrixProblems({ ...base, rows: offAsserted }, criteria).includes('AC-1 x web x pointer x flag off: flag-off evidence must start "no behavior change:" (a diff against the base) or "ruling:"'));
  assert.match(matrixProblems({ ...base, flags: ["on"], rows }, criteria)[0], /no "off"/);
  assert.match(matrixProblems({ surfaces: [], inputs: ["pointer"], rows }, criteria)[0], /no surfaces or no input modes/);
  const anyInputWithoutReason = [{ criterion: "AC-1", surface: "web", input: "*", evidence: "covered" }];
  assert.equal(matrixProblems({ surfaces: ["web"], inputs: ["pointer"], rows: anyInputWithoutReason }, criteria).length, 1, "* needs a not input-driven reason");
});

test("surface wildcards require named evidence, compose with input scoping, and group uncovered cells", () => {
  const criteria = ticketCriteria(TICKET);
  const base = { surfaces: ["web", "desktop"], inputs: ["pointer", "keyboard"], flags: ["on", "off"] };
  const ref = "checks/drag.test.mjs::drags a row";
  const evidence = `not surface-specific: not input-driven: ${ref}`;
  const row = (flag, proof) => ({ criterion: "AC-1", surface: "*", input: "*", flag, evidence: proof });
  const shared = (rows, ids = criteria.slice(0, 1)) => matrixProblems({ ...base, rows }, ids);
  assert.deepEqual(shared([row("on", evidence), row("off", evidence)]), []);

  const missing = "4 missing matrix cells: web x pointer x flag off, web x keyboard x flag off, desktop x pointer x flag off";
  for (const unproven of [`not input-driven: ${ref}`, "not surface-specific: not input-driven: generic claim"]) {
    assert.deepEqual(shared([row("on", evidence), row("off", unproven)]), [`AC-1: ${missing}`]);
  }
  assert.deepEqual(shared([row("on", evidence)], criteria), [
    `AC-1: ${missing}`,
    "AC-2: 8 missing matrix cells: web x pointer x flag on, web x keyboard x flag on, web x pointer x flag off",
  ]);

  const off = (input, proof) => ({ ...row("off", `not surface-specific: ${proof}`), input });
  assert.deepEqual(shared([row("on", evidence), off("pointer", `no behavior change: ${ref}`), off("keyboard", `ruling: ${ref}`)]), []);
  assert.ok(shared([row("on", evidence), off("pointer", ref)]).some((problem) =>
    problem.startsWith("AC-1 x web x pointer x flag off: flag-off evidence must start")));
});

test("every criterion needs a MET audit row of a known type with a ref; anything else blocks done", () => {
  const criteria = ticketCriteria(TICKET);
  const row = (id, verdict, type, ref) => `| ${id} | ${verdict} | ${type} | ${ref} |\n`;
  const met = (id, type, ref) => row(id, "MET", type, ref);
  assert.deepEqual(auditProblems(met("AC-1", "script", "pnpm test:lanes") + met("AC-2", "screenshot", "capture-2.png"), criteria), []);
  assert.deepEqual(auditProblems(met("AC-1", "source-trace", "apps/app/a.tsx:12") + met("AC-2", "source-trace", ""), criteria), ["AC-2: MET needs a ref naming the source-trace"]);
  assert.deepEqual(auditProblems(met("AC-1", "api-read", "GET /x"), criteria), ["AC-2: not audited"]);
  assert.deepEqual(auditProblems(met("AC-1", "script", "run") + row("AC-2", "PARTIAL", "screenshot", "shot.png"), criteria), ["AC-2: PARTIAL (shot.png)"]);
  assert.deepEqual(auditProblems(met("AC-1", "script", "run") + row("AC-2", "MISSED", "screenshot", ""), criteria), ["AC-2: MISSED"]);
  assert.deepEqual(auditProblems(met("AC-1", "script", "") + met("AC-2", "script", "run"), criteria), ["AC-1: MET needs a ref naming the script"]);
  assert.match(auditProblems(met("AC-1", "vibes", "x") + met("AC-2", "script", "run"), criteria)[0], /evidence type must be one of test, script, screenshot, api-read/);
  assert.deepEqual(auditProblems(met("AC-1", "script", "run") + met("AC-2", "script", "run") + met("AC-9", "script", "run"), criteria), ["AC-9: audit row for a criterion the ticket does not list"]);
  assert.deepEqual(auditProblems(row("AC-1", "VERDICT", "test", "REF") + met("AC-2", "script", "run"), criteria), ["AC-1: not audited"], "the unfilled skeleton row is not an audit");
  assert.deepEqual(auditProblems("", criteria).length, 2);
});

test("a test ref must name a file that exists: in the worktree at a candidate audit, at HEAD at the gate", () => {
  const criteria = ticketCriteria(TICKET).slice(0, 1);
  const dir = mkdtempSync(path.join(tmpdir(), "criteria-evidence-"));
  try {
    const git = (...args) => execFileSync("git", ["-C", dir, "-c", "user.email=a@b.c", "-c", "user.name=t", ...args], { stdio: "ignore" });
    git("init", "-q");
    writeFileSync(path.join(dir, "drag.spec.ts"), "");
    git("add", "drag.spec.ts");
    git("commit", "-qm", "test");
    writeFileSync(path.join(dir, "untracked.spec.ts"), "");
    const rows = (ref) => `| AC-1 | MET | test | ${ref} |\n`;
    assert.deepEqual(auditProblems(rows("drag.spec.ts::drags a row"), criteria, dir, EvidenceAt.Head), []);
    assert.deepEqual(auditProblems(rows("untracked.spec.ts"), criteria, dir, EvidenceAt.Head), ["AC-1: the test untracked.spec.ts does not exist at HEAD; a planned test is not evidence"]);
    assert.deepEqual(auditProblems(rows("missing.spec.ts"), criteria, dir, EvidenceAt.Head), ["AC-1: the test missing.spec.ts does not exist at HEAD; a planned test is not evidence"]);
    // The candidate audit runs before the first commit, so an uncommitted test the writer just wrote is real evidence.
    assert.deepEqual(auditProblems(rows("untracked.spec.ts"), criteria, dir), []);
    assert.deepEqual(auditProblems(rows("missing.spec.ts"), criteria, dir), ["AC-1: the test missing.spec.ts does not exist in the worktree; a planned test is not evidence"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a fleet unit's member tickets are audited with the session's ticket, as <slug>:AC-n (ISS-13924)", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "criteria-members-"));
  try {
    execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
    const gitDir = execFileSync("git", ["-C", dir, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim();
    writeFileSync(path.join(gitDir, "vibe-session.json"), JSON.stringify({ memberTickets: ["ISS-124"] }));
    const ticket = path.join(dir, "ticket.md");
    const member = path.join(dir, "member.md");
    const audit = path.join(dir, "audit.md");
    const matrix = path.join(dir, "matrix.json");
    writeFileSync(ticket, TICKET);
    writeFileSync(member, "- Acceptance criteria:\n  - [ ] The group header shows its count\n");
    const met = (id) => `| ${id} | MET | script | pnpm test |\n`;
    const cells = (ids) => JSON.stringify({ surfaces: ["web"], inputs: ["*"], flags: [], rows: ids.map((criterion) => ({ criterion, surface: "web", input: "*", evidence: "not input-driven: unit test" })) });
    const run = (...extra) => {
      const result = spawnSync(process.execPath, [SCRIPT, "--worktree", dir, "--ticket", ticket, "--audit", audit, "--matrix", matrix, ...extra],
        { encoding: "utf8", env: { ...process.env, FLEET_HOME: dir } });
      return { ...result, json: JSON.parse(result.stdout) };
    };
    writeFileSync(audit, met("AC-1") + met("AC-2"));
    writeFileSync(matrix, cells(["AC-1", "AC-2"]));
    const needsReview = "this session delivers a unit (member tickets or a PRD); pass --review <review.json> and --prd <slug>=<body> for its PRD, so every member and PRD criterion is checked for applicable visual QA (unit-review.mjs)";
    assert.deepEqual(run().json.problems, ["member ISS-124 is recorded on the session but has no --member body; its criteria are not audited", needsReview]);
    const unaudited = run("--member", `ISS-124=${member}`);
    assert.equal(unaudited.status, 0, unaudited.stderr);
    assertPolicyAdvisory(unaudited.stderr, "CRITERIA_UNVERIFIED", /ISS-124:AC-1: not audited/, /update the criteria audit/);
    assert.match(readFileSync(path.join(gitDir, "vibe-policy-advisories.jsonl"), "utf8"), /ISS-124:AC-1: not audited/);
    assert.deepEqual(unaudited.json.problems, ["ISS-124:AC-1: not audited", "ISS-124:AC-1: 1 missing matrix cell: web x *", needsReview]);
    writeFileSync(audit, met("AC-1") + met("AC-2") + met("ISS-124:AC-1"));
    writeFileSync(matrix, cells(["AC-1", "AC-2", "ISS-124:AC-1"]));
    const review = path.join(dir, "review.json");
    writeFileSync(path.join(dir, "sessions-web.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
    const rows = (ids) => ids.flatMap((criterion) => [
      { criterion, part: "code", verdict: "MET", ref: "ticket.md:1" },
      { criterion, part: "visual", verdict: "MET", page: "Sessions", surface: "Web", capture: "sessions-web.png" },
    ]);
    writeFileSync(review, JSON.stringify({ pages: ["Sessions"], surfaces: ["Web"], listQueries: [], rows: rows(["AC-1", "AC-2"]) }));
    const unreviewed = run("--member", `ISS-124=${member}`, "--review", review, "--slug", "ISS-1");
    assert.deepEqual(unreviewed.json.problems, ["GAP ISS-124 AC-1: no visual QA capture for Sessions on Web"], "a member criterion without visual QA blocks");
    writeFileSync(review, JSON.stringify({ pages: ["Sessions"], surfaces: ["Web"], listQueries: [], rows: rows(["AC-1", "AC-2", "ISS-124:AC-1"]) }));
    const passing = run("--member", `ISS-124=${member}`, "--review", review, "--slug", "ISS-1");
    assert.equal(passing.status, 0);
    assert.deepEqual(passing.json.criteria, ["AC-1", "AC-2", "ISS-124:AC-1"]);
    const applies = ["AC-1", "AC-2", "ISS-124:AC-1"].map((criterion) => ({ criterion, pages: ["Sessions"], reason: "grouping exists on Sessions only" }));
    writeFileSync(review, JSON.stringify({ pages: ["Sessions", "Documents"], surfaces: ["Web"], listQueries: [], rows: rows(["AC-1", "AC-2", "ISS-124:AC-1"]), applies }));
    const declared = run("--member", `ISS-124=${member}`, "--review", review, "--slug", "ISS-1");
    assert.equal(declared.status, 0, JSON.stringify(declared.json));
    assert.deepEqual(declared.json.notApplicable, ["N/A ISS-1 AC-1: pages Documents: grouping exists on Sessions only", "N/A ISS-1 AC-2: pages Documents: grouping exists on Sessions only",
      "N/A ISS-124 AC-1: pages Documents: grouping exists on Sessions only"], "ISS-14694 AC-1: the audit passes the unit review's N/A lines to the operator, as it does its NOT-VISIBLE lines");
    const program = path.join(dir, "programs", "example");
    mkdirSync(program, { recursive: true });
    const rulings = path.join(program, "rulings.md");
    writeFileSync(rulings, "# Rulings\n- Ruling 2026-11-20 (operator message: chat): \"ISS-124 is checked after merge\"\n");
    writeFileSync(review, JSON.stringify({ pages: ["Sessions"], surfaces: ["Web"], listQueries: [], rows: rows(["AC-1", "AC-2"]), dispositions: [{ criterion: "ISS-124:AC-1", rulings: "programs/example/rulings.md", line: 2 }] }));
    for (const extra of [[], ["--rulings", rulings]]) {
      const unregistered = run("--member", `ISS-124=${member}`, "--review", review, "--slug", "ISS-1", ...extra);
      assert.match(unregistered.json.problems.join(), /disposition refused: .* \(no program is known/, "with no registered program --rulings names nothing by itself");
    }
    writeFileSync(path.join(program, "board.json"), JSON.stringify({ writers: { w: { worktree: dir } } }));
    const disposed = run("--member", `ISS-124=${member}`, "--review", review, "--slug", "ISS-1");
    assert.equal(disposed.status, 0, JSON.stringify(disposed.json));
    assert.deepEqual(disposed.json.disposed, [`DISPOSED ISS-124 AC-1: ${rulings}:2: - Ruling 2026-11-20 (operator message: chat): "ISS-124 is checked after merge"`],
      "ISS-14694 AC-5: the audit passes a gap disposed by an operator ruling, and shows it with its citation");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a criterion that needs the product running on a surface is not met by typecheck or unit tests alone", () => {
  const criteria = [{ id: "AC-1", text: "Bulk Favorite works and is verified on web and Desktop" }, { id: "AC-2", text: "The batch route returns per-item results" }];
  const row = (id, type, ref) => `| ${id} | MET | ${type} | ${ref} |\n`;
  const runtime = "AC-1: it needs the product running on a surface, so typecheck, unit-test or source evidence alone does not meet it; add a screenshot, e2e or control row";
  assert.deepEqual(auditProblems(row("AC-1", "script", "pnpm typecheck") + row("AC-1", "script", "pnpm test --filter app") + row("AC-2", "script", "pnpm test"), criteria), [runtime]);
  assert.deepEqual(auditProblems(row("AC-1", "source-trace", "packages/app/bar.tsx:40") + row("AC-2", "script", "pnpm test"), criteria), [runtime]);
  assert.deepEqual(auditProblems(row("AC-1", "screenshot", "desktop-bulk-favorite.png") + row("AC-2", "script", "pnpm test"), criteria), []);
  assert.deepEqual(auditProblems(row("AC-1", "script", "pnpm control web screenshot sessions") + row("AC-2", "script", "pnpm test"), criteria), []);
  assert.deepEqual(auditProblems(row("AC-1", "script", "dagger call e-2-e --spec bulk.spec.ts") + row("AC-2", "script", "pnpm test"), criteria), []);
  // A criterion waiting on another ticket's work follows the waiting rules alone; the runtime rule adds nothing to it.
  const waiting = `| AC-1 | PARTIAL | source-trace | not met yet: waits on ISS-9 |\n${row("AC-2", "script", "pnpm test")}`;
  assert.deepEqual(auditProblems(waiting, criteria, null, undefined, { passingOn: true, statuses: { "ISS-9": "IN_PROGRESS" } }), []);
});

test("passing on lists open waiting criteria and a PR still needs post-merge evidence", () => {
  const criteria = [{ id: "AC-1", text: "The group header shows the server count" }, { id: "AC-2", text: "Rows reorder" }];
  const audit = (ref) => `| AC-1 | PARTIAL | source-trace | ${ref} |\n| AC-2 | MET | script | pnpm test |\n`;
  const run = (ref, options) => {
    const waiting = [];
    return { problems: auditProblems(audit(ref), criteria, null, undefined, { waiting, ...options }), waiting };
  };
  const open = { passingOn: true, statuses: { "ISS-9": "IN_PROGRESS" } };
  assert.deepEqual(run("not met yet: waits on ISS-9", open), { problems: [], waiting: ["AC-1 waits on ISS-9"] });
  assert.deepEqual(run("not met yet: waits on ISS-9", { statuses: open.statuses }).problems,
    ["AC-1: waits on ISS-9; a pull request needs a sourced post-merge operator ruling, a live open BLOCKS target, and an explicit unmet disclosure in the ticket"], "the refusal names the missing PR evidence");
  assert.deepEqual(run("not met yet: waits on the API team", open).problems, ["AC-1: a waiting row names the ticket it waits on: not met yet: waits on <ticket>"]);
  assert.deepEqual(run("not met yet: waits on ISS-9", { passingOn: true, statuses: { "ISS-9": "DONE" } }).problems,
    ["AC-1: waits on ISS-9, which is DONE; check the criterion against the shipped work instead"]);
  assert.deepEqual(run("not met yet: waits on ISS-9", { passingOn: true, statuses: {} }).problems,
    ["AC-1: waits on ISS-9, whose status was not given; pass --ticket-status ISS-9=<its status>"], "the status comes from the caller, never a network read");
  assert.deepEqual(run("only half the rows reorder", open).problems, ["AC-1: PARTIAL (only half the rows reorder)"], "any other PARTIAL row still blocks");
});

test("the CLI reads --passing-on and --ticket-status and prints the waiting criteria", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "criteria-waiting-"));
  try {
    execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
    const ticket = path.join(dir, "ticket.md");
    const audit = path.join(dir, "audit.md");
    const matrix = path.join(dir, "matrix.json");
    writeFileSync(ticket, "## Acceptance criteria\n\n- [ ] The group header shows the server count\n");
    writeFileSync(audit, "| AC-1 | PARTIAL | source-trace | not met yet: waits on ISS-9 |\n");
    writeFileSync(matrix, JSON.stringify({ surfaces: ["web"], inputs: ["*"], flags: [], rows: [{ criterion: "AC-1", surface: "web", input: "*", evidence: "not input-driven: waits on ISS-9" }] }));
    const run = (...extra) => spawnSync(process.execPath, [SCRIPT, "--worktree", dir, "--ticket", ticket, "--audit", audit, "--matrix", matrix, ...extra], { encoding: "utf8" });
    const passedOn = run("--passing-on", "--ticket-status", "ISS-9=TODO");
    assert.equal(passedOn.status, 0, passedOn.stdout + passedOn.stderr);
    assert.deepEqual(JSON.parse(passedOn.stdout).waiting, ["AC-1 waits on ISS-9"]);
    const beforePullRequest = run("--ticket-status", "ISS-9=TODO");
    assert.equal(beforePullRequest.status, 0, beforePullRequest.stderr);
    assert.match(JSON.parse(beforePullRequest.stdout).problems.join("\n"), /AC-1: waits on ISS-9/);
    assertPolicyAdvisory(beforePullRequest.stderr, "CRITERIA_UNVERIFIED", /waits on ISS-9/, /update the criteria audit/);
    const completedDependency = run("--passing-on", "--ticket-status", "ISS-9=DONE");
    assert.equal(completedDependency.status, 0, completedDependency.stderr);
    assert.match(JSON.parse(completedDependency.stdout).problems.join("\n"), /ISS-9, which is DONE/);
    assertPolicyAdvisory(completedDependency.stderr, "CRITERIA_UNVERIFIED", /ISS-9, which is DONE/, /update the criteria audit/);

    const noProviderHome = path.join(dir, "no-provider-home");
    execFileSync("mkdir", ["-p", noProviderHome]);
    const noProviderEnv = { ...process.env, HOME: noProviderHome };
    delete noProviderEnv.CLAUDE_CODE_SESSION_ID;
    delete noProviderEnv.CODEX_THREAD_ID;
    writeFileSync(audit, "| AC-1 | PARTIAL | source-trace | not met yet: waits on #9 |\n");
    const providerNone = spawnSync(process.execPath, [SCRIPT, "--worktree", dir, "--ticket", ticket, "--audit", audit, "--matrix", matrix,
      "--passing-on", "--ticket-status", "#9=TODO"], { encoding: "utf8", env: noProviderEnv });
    assert.equal(providerNone.status, 0, providerNone.stdout + providerNone.stderr);
    assert.deepEqual(JSON.parse(providerNone.stdout).waiting, ["AC-1 waits on #9"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ISS-14136 AC-4: the audit script refuses a ticket, and a member ticket, whose criteria sit outside the section", (t) => {
  const dir = proofFolder(t);
  const file = (name, content) => { writeFileSync(path.join(dir, name), content); return path.join(dir, name); };
  const audit = file("audit.md", "| AC-1 | MET | script | pnpm test |\n| AC-2 | MET | script | pnpm test |\n");
  const matrix = file("matrix.json", JSON.stringify({ surfaces: ["cli"], inputs: ["*"], flags: [], rows: ["AC-1", "AC-2"].map((criterion) => ({ criterion, surface: "cli", input: "*", evidence: "not input-driven: unit test" })) }));
  const run = (ticket, ...extra) => spawnSync(process.execPath, [SCRIPT, "--worktree", dir, "--ticket", ticket, "--audit", audit, "--matrix", matrix, ...extra], { encoding: "utf8" });
  const clean = run(file("ticket.md", TICKET));
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  const stray = run(file("stray.md", `${TICKET}\n## Added criteria\n\n- [ ] A third thing happens\n`));
  assert.equal(stray.status, 0);
  assert.deepEqual(JSON.parse(stray.stdout).problems, [UNREAD("Added criteria")]);
  const member = run(file("ticket.md", TICKET), "--member", `ISS-124=${file("member.md", "- Acceptance criteria:\n  - [ ] The header shows its count\n\n## Added criteria\n\n- [ ] It also sorts\n")}`);
  assert.equal(member.status, 0);
  assert.ok(JSON.parse(member.stdout).problems.includes(`member ISS-124: ${UNREAD("Added criteria")}`), member.stdout);
});

test("the audit script accepts a marked criterion without matrix cells, alone and through the unit review", (t) => {
  const dir = proofFolder(t);
  const file = (name, content) => { writeFileSync(path.join(dir, name), content); return path.join(dir, name); };
  const ticket = file("ticket.md", `## Acceptance criteria\n\n- [ ] ${NO_SURFACE_FIXTURES[2].text}\n`);
  const id = "AC-16";
  const matrix = file("matrix.json", JSON.stringify({ surfaces: ["cli"], inputs: ["*"], flags: [], rows: [] }));
  const review = file("review.json", JSON.stringify({ pages: [], surfaces: [], listQueries: [], rows: [{ criterion: id, part: "code", verdict: "MET", ref: `${PROOF_TEST}:2` }] }));
  const run = (audit, ...extra) => {
    const result = spawnSync(process.execPath, [SCRIPT, "--worktree", dir, "--ticket", ticket, "--audit", file("audit.md", audit), "--matrix", matrix, ...extra], { encoding: "utf8" });
    return { status: result.status, json: JSON.parse(result.stdout) };
  };
  const marked = markLine(id) + testRow(id);
  assert.deepEqual(run(marked), { status: 0, json: { ok: true, criteria: [id], problems: [], noSurface: [`NO-SURFACE ${id}: Desktop here is the client process, not a screen`] } });
  const unmarked = run(testRow(id));
  const missing = `${id}: 1 missing matrix cell: cli x *`;
  assert.deepEqual([unmarked.status, unmarked.json.problems], [0, [`${id}: ${NEEDS_APP_RUN}`, missing]]);
  const inUnit = run(marked, "--review", review, "--slug", "ISS-1");
  assert.deepEqual([inUnit.status, inUnit.json.problems, inUnit.json.noSurface], [0, [], [`NO-SURFACE ISS-1 ${id}: Desktop here is the client process, not a screen`]]);
  const unmarkedInUnit = run(testRow(id), "--review", review, "--slug", "ISS-1");
  assert.deepEqual([unmarkedInUnit.status, unmarkedInUnit.json.problems], [0, [`${id}: ${NEEDS_APP_RUN}`, missing, `GAP ISS-1 ${id}: ${NAMES_DESKTOP}`]]);
});

test("ISS-14136 AC-2: the audit script reports a marked criterion whose test file is missing once, through its row", (t) => {
  const dir = proofFolder(t);
  const file = (name, content) => { writeFileSync(path.join(dir, name), content); return path.join(dir, name); };
  const ticket = file("ticket.md", `## Acceptance criteria\n\n- [ ] ${NO_SURFACE_FIXTURES[2].text}\n`);
  const id = "AC-16";
  const matrix = file("matrix.json", JSON.stringify({ surfaces: ["cli"], inputs: ["*"], flags: [], rows: [{ criterion: id, surface: "cli", input: "*", evidence: "not input-driven: unit test" }] }));
  const audit = file("audit.md", markLine(id) + testRow(id, "a planned one", "checks/planned.test.mjs"));
  const result = spawnSync(process.execPath, [SCRIPT, "--worktree", dir, "--ticket", ticket, "--audit", audit, "--matrix", matrix], { encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout).problems, [`${id}: the test checks/planned.test.mjs does not exist in the worktree; a planned test is not evidence`]);
});

test("ISS-14136 AC-2: an unmarked row whose test ref is a directory passes in the worktree, as before the mark", (t) => {
  const dir = proofFolder(t);
  const criteria = ticketCriteria(TICKET).slice(0, 1);
  assert.deepEqual(auditProblems("| AC-1 | MET | test | checks::drags a row |\n", criteria, dir, EvidenceAt.Worktree), []);
});

test("ISS-14694 AC-2 D-10 C-01: the audit passes the unit review's DELIVERED-ELSEWHERE lines to the operator as deliveredElsewhere", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "criteria-elsewhere-"));
  try {
    execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
    const ticket = path.join(dir, "ticket.md");
    const audit = path.join(dir, "audit.md");
    const matrix = path.join(dir, "matrix.json");
    const prd = path.join(dir, "prd.md");
    const review = path.join(dir, "review.json");
    writeFileSync(ticket, TICKET);
    writeFileSync(audit, "| AC-1 | MET | script | pnpm test |\n| AC-2 | MET | script | pnpm test |\n");
    writeFileSync(matrix, JSON.stringify({ surfaces: ["web"], inputs: ["*"], flags: [], rows: ["AC-1", "AC-2"].map((criterion) => ({ criterion, surface: "web", input: "*", evidence: "not input-driven: unit test" })) }));
    writeFileSync(prd, "## Acceptance criteria\n\n- [ ] Group by owner where available.\n");
    writeFileSync(review, JSON.stringify({ pages: [], surfaces: [], listQueries: [], rows: ["AC-1", "AC-2"].map((criterion) => ({ criterion, part: "code", verdict: "MET", ref: "ticket.md:1" })),
      deliveredElsewhere: [{ criterion: "PRD-7:AC-1", pr: "acme/web#12" }] }));
    const bin = path.join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(path.join(bin, "gh"), "#!/bin/sh\n[ \"$*\" = \"pr view 12 --repo acme/web --json state,mergedAt\" ] && echo '{\"state\":\"MERGED\",\"mergedAt\":\"2026-11-20T10:00:00Z\"}' && exit 0\nexit 1\n");
    chmodSync(path.join(bin, "gh"), 0o755);
    const result = spawnSync(process.execPath, [SCRIPT, "--worktree", dir, "--ticket", ticket, "--audit", audit, "--matrix", matrix, "--prd", `PRD-7=${prd}`, "--review", review, "--slug", "ISS-1"],
      { encoding: "utf8", env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).deliveredElsewhere, ["DELIVERED-ELSEWHERE PRD-7 AC-1: acme/web#12 merged 2026-11-20T10:00:00Z"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AC-9 N-06 N-09: the audit script reads a numbered ticket with a lettered criterion, audits each by its own id and refuses an id given twice", (t) => {
  const dir = proofFolder(t);
  const file = (name, content) => { writeFileSync(path.join(dir, name), content); return path.join(dir, name); };
  const ids = ["AC-1", "AC-6", "AC-6a", "AC-7"];
  const matrix = file("matrix.json", JSON.stringify({ surfaces: ["cli"], inputs: ["*"], flags: [],
    rows: ids.map((criterion) => ({ criterion, surface: "cli", input: "*", evidence: "not input-driven: unit test" })) }));
  const audit = file("audit.md", ids.map((id) => `| ${id} | MET | source-trace | criteria-list.mjs:1 |\n`).join(""));
  const run = (body) => spawnSync(process.execPath, [SCRIPT, "--worktree", dir, "--ticket", file("ticket.md", body), "--audit", audit, "--matrix", matrix], { encoding: "utf8" });
  const read = run("## Acceptance criteria\n\n1. The export runs.\n6. The file is named.\n6a. The name carries the date.\n7. The export finishes.\n\nSource: a note.\n");
  assert.equal(read.status, 0, read.stdout + read.stderr);
  assert.deepEqual(JSON.parse(read.stdout).criteria, ids);
  const twice = run("## Acceptance criteria\n\n1. The export runs.\n6. The file is named.\n6a. The name carries the date.\n6a. The date is local.\n7. The export finishes.\n");
  assert.equal(twice.status, 0);
  assert.deepEqual(JSON.parse(twice.stdout).problems, ["the ticket lists criterion AC-6a more than once; give each criterion its own id"]);
});

test("AC-9 N-10: a member ticket's criteria keep their own ids, and a member's id given twice is reported under that member", () => {
  const bodies = { "member.md": "## Acceptance criteria\n\n1. One.\n1a. One a.\n", "twice.md": "## Acceptance criteria\n\n1. a\n1. b\n" };
  assert.deepEqual(memberCriteria(["ISS-124=member.md"], [], (name) => bodies[name]), { criteria: [
    { id: "ISS-124:AC-1", text: "One." }, { id: "ISS-124:AC-1a", text: "One a." },
  ], problems: [] });
  assert.deepEqual(memberCriteria(["ISS-125=twice.md"], [], (name) => bodies[name]).problems,
    ["member ISS-125: the ticket lists criterion AC-1 more than once; give each criterion its own id"]);
});

test("AC-9 N-09 N-10: through the unit review, a review.json row naming a lettered criterion counts for that criterion of the ticket", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "criteria-lettered-"));
  try {
    execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
    const ticket = path.join(dir, "ticket.md");
    const audit = path.join(dir, "audit.md");
    const matrix = path.join(dir, "matrix.json");
    const review = path.join(dir, "review.json");
    writeFileSync(ticket, "## Acceptance criteria\n\n6. The audit requires visual QA for the review\n6a. The refusal names the criterion\n");
    writeFileSync(audit, "| AC-6 | MET | script | pnpm test |\n| AC-6a | MET | script | pnpm test |\n");
    writeFileSync(matrix, JSON.stringify({ surfaces: ["cli"], inputs: ["*"], flags: [], rows: ["AC-6", "AC-6a"].map((criterion) => ({ criterion, surface: "cli", input: "*", evidence: "not input-driven: unit test" })) }));
    writeFileSync(path.join(dir, "review.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
    const run = (criteria) => {
      writeFileSync(review, JSON.stringify({ pages: ["Review"], surfaces: ["Web"], listQueries: [], rows: criteria.map((criterion) => ({ criterion, part: "visual", verdict: "MET", page: "Review", surface: "Web", capture: "review.png" })) }));
      return spawnSync(process.execPath, [SCRIPT, "--worktree", dir, "--ticket", ticket, "--audit", audit, "--matrix", matrix, "--review", review, "--slug", "ISS-1"], { encoding: "utf8" });
    };
    const both = run(["AC-6", "AC-6a"]);
    assert.equal(both.status, 0, both.stdout + both.stderr);
    assert.deepEqual(JSON.parse(both.stdout).criteria, ["AC-6", "AC-6a"]);
    const missing = run(["AC-6"]);
    assert.equal(missing.status, 0);
    assert.deepEqual(JSON.parse(missing.stdout).problems.map((problem) => problem.split(":")[0]), ["GAP ISS-1 AC-6a"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AC-9 N-17 GR14-1: an uppercase lettered criterion is audited by its own id as written, alone and through the unit review", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "criteria-upper-"));
  try {
    execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
    const ticket = path.join(dir, "ticket.md");
    const audit = path.join(dir, "audit.md");
    const matrix = path.join(dir, "matrix.json");
    const review = path.join(dir, "review.json");
    writeFileSync(ticket, "## Acceptance criteria\n\n2. The audit requires visual QA for the review\n2A. The refusal names the criterion\n");
    writeFileSync(audit, "| AC-2 | MET | script | pnpm test |\n| AC-2A | MET | script | pnpm test |\n");
    writeFileSync(matrix, JSON.stringify({ surfaces: ["cli"], inputs: ["*"], flags: [], rows: ["AC-2", "AC-2A"].map((criterion) => ({ criterion, surface: "cli", input: "*", evidence: "not input-driven: unit test" })) }));
    const alone = spawnSync(process.execPath, [SCRIPT, "--worktree", dir, "--ticket", ticket, "--audit", audit, "--matrix", matrix], { encoding: "utf8" });
    assert.equal(alone.status, 0, alone.stdout + alone.stderr);
    assert.deepEqual(JSON.parse(alone.stdout).criteria, ["AC-2", "AC-2A"]);
    writeFileSync(path.join(dir, "review.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
    const run = (criteria) => {
      writeFileSync(review, JSON.stringify({ pages: ["Review"], surfaces: ["Web"], listQueries: [], rows: criteria.map((criterion) => ({ criterion, part: "visual", verdict: "MET", page: "Review", surface: "Web", capture: "review.png" })) }));
      return spawnSync(process.execPath, [SCRIPT, "--worktree", dir, "--ticket", ticket, "--audit", audit, "--matrix", matrix, "--review", review, "--slug", "ISS-1"], { encoding: "utf8" });
    };
    const both = run(["AC-2", "AC-2A"]);
    assert.equal(both.status, 0, both.stdout + both.stderr);
    const missing = run(["AC-2"]);
    assert.equal(missing.status, 0);
    assert.deepEqual(JSON.parse(missing.stdout).problems.map((problem) => problem.split(":")[0]), ["GAP ISS-1 AC-2A"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
