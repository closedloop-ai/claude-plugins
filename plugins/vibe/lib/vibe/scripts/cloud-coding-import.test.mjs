// Side by side jobs, the base branch, kept commits and identity (ISS-16226 AC-105 to AC-108), with no provider connected.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { cloudPrProblem, dispatchBrief, generateBrief, importFromGit, importResult, importWitnessPath, receiptPath, requireVibeSession, runCloudDispatch } from "./cloud-worker.mjs";
import { overlappingFiles } from "./cloud-branch.mjs";
import { BOARD, dispatch, FOOTER, job, log, OPERATOR, program, push, repository, REVIEWED, SESSIONS, step } from "./cloud-coding-test-fixture.mjs";
import { importedMessage, withoutIdentity } from "./cloud-identity.mjs";
import { defaultBranchName } from "./fetched-default.mjs";
import { git, readSessionRecord } from "./session-record.mjs";
import { capturePolicyStderr } from "../../../skills/vibe/scripts/policy-refusal-guard-test-support.mjs";

test("AC-105 cloud jobs share a ticket when their files differ; an overlap names the files and the other job", t => {
  const repo = repository(t);
  const board = program(repo);
  const writer = (name, files, { tree = name, where = "cloud", extra = [], fails } = {}) => {
    const result = spawnSync(process.execPath, [BOARD, board, "writer", name, "--tickets", "ENG-123", "--where", where, "--worktree", path.join(repo.root, tree),
      ...(files ? ["--files", files] : []), ...extra], { env: repo.env, cwd: repo.root, encoding: "utf8" });
    assert.equal(result.status !== 0, Boolean(fails), result.stdout + result.stderr);
    return result.stderr + result.stdout;
  };
  const rows = () => Object.keys(JSON.parse(readFileSync(path.join(board, "board.json"), "utf8")).writers);
  assert.doesNotMatch(writer("parser", "src/parser/**,docs/parser.md"), /ASSIGNMENT_OVERLAP/);
  assert.doesNotMatch(writer("writer", "src/writer"), /ASSIGNMENT_OVERLAP/);
  const refused = writer("third", "src/parser/lexer.ts,src/other.ts", { fails: true });
  assert.match(refused, /ENG-123 already belongs to writer parser and both change src\/parser\/lexer\.ts; fold into writer parser/);
  assert.match(refused, /--separate-reason/);
  assert.match(writer("local", "src/local", { where: "local", fails: true }), /ENG-123 already belongs to writer parser; fold into writer parser/, "a laptop writer is unchanged");
  assert.match(writer("same-tree", "src/same", { tree: "parser", fails: true }), /already belongs to writer parser; fold/, "one worktree holds one job");
  assert.match(writer("writer", "src/parser/a.ts", { fails: true }), /both change src\/parser\/a\.ts/, "a later declaration is checked too");
  assert.deepEqual(rows(), ["parser", "writer"]);
  assert.match(writer("undeclared", null), /ASSIGNMENT_OVERLAP_UNVERIFIED[\s\S]*writer parser also works on ENG-123; declare the files/, "a missing declaration warns");
  writer("third", "src/parser/lexer.ts", { extra: ["--separate-reason", "keep the lexer apart"] });
  assert.deepEqual(rows(), ["parser", "writer", "undeclared", "third"]);
});

test("AC-105 declared paths, folders and globs overlap when they can name one file", () => {
  const overlap = (left, right) => [overlappingFiles([left], [right]).length > 0, overlappingFiles([right], [left]).length > 0];
  for (const [left, right] of [["a.ts", "a.ts"], ["src", "src/a.ts"], ["src/**", "src/a/b.ts"], ["src/*.ts", "src/a.ts"], ["src/**", "src/a/*.ts"], ["**/*.ts", "docs/*"], [".", "a.ts"], ["src/**", "src"],
    ["src/**/*.ts", "src/parser"], ["**/*.ts", "src"], ["src/*/index.ts", "src/a"], ["**/*.yml", ".github/workflows/ci.yml"], ["**/*.yml", ".github"]]) {
    assert.deepEqual(overlap(left, right), [true, true], `${left} ${right}`);
  }
  for (const [left, right] of [["a.ts", "b.ts"], ["src/a", "src/ab/c.ts"], ["src/*.ts", "src/a.md"], ["src/*.ts", "src/a/b.ts"], ["src/a/**", "src/b/**"]]) {
    assert.deepEqual(overlap(left, right), [false, false], `${left} ${right}`);
  }
});

test("AC-106 a session and its cloud job start from the named base, and a base that moves does not break the import", async t => {
  const repo = repository(t);
  const combined = push(repo, "combined", { "parser.txt": "one\ncombined\n" });
  assert.match(repo.run(SESSIONS, ["new", "--repo", repo.checkout, "--slug", "missing", "--summary", "x", "--base", "nowhere", "--operator-id", "o", "--operator-email", "o@example.test"], { fails: true }),
    /--base nowhere is not a branch on origin; push it first/);
  const made = job(repo, "based", { base: "origin/combined" });
  assert.deepEqual([readSessionRecord(made.worktree).baseBranch, repo.at(made.worktree, "rev-parse", "HEAD")], ["combined", combined]);
  push(repo, "combined", { "parser.txt": "moved before the dispatch\n" }, "origin/combined");
  const { receipt, sent, request } = await dispatch(made, [step("parser.txt", "one\ncombined\ntwo")]);
  assert.deepEqual([receipt.baseBranch, receipt.baseCommit], ["combined", combined]);
  assert.match(sent[0], new RegExp(`Base: combined\\.[\\s\\S]*Fetch refs/heads/combined from origin and confirm ${combined} is an ancestor of FETCH_HEAD\\. Check out ${combined}`));
  push(repo, "combined", { "parser.txt": "moved after the dispatch\n" }, "origin/combined");
  importResult(request, receipt);
  assert.equal(readFileSync(path.join(made.worktree, "parser.txt"), "utf8"), "one\ncombined\ntwo\n");

  // Once the base is merged and deleted, comparisons return to the default branch.
  const base = () => defaultBranchName((...args) => repo.at(made.worktree, ...args));
  assert.equal(base(), "combined");
  repo.at(repo.checkout, "push", "--quiet", "origin", ":combined");
  repo.at(made.worktree, "fetch", "--quiet", "--prune", "origin");
  assert.equal(base(), "main");
  repo.run(SESSIONS, ["touch", "--worktree", made.worktree, "--base", "main"]);
  assert.equal(readSessionRecord(made.worktree).baseBranch, "main");
});

test("AC-106 a request can name its own base, and a result built on later base commits is refused", async t => {
  const repo = repository(t);
  const combined = push(repo, "combined", { "writer.txt": "combined\n" });
  const missing = job(repo, "nobase", { baseBranch: "nowhere" });
  await assert.rejects(runCloudDispatch("dispatch", missing.request(), { start: () => assert.fail("nothing starts") }), /base branch nowhere is not on origin; push it first/);
  const made = job(repo, "own-base", { baseBranch: "combined" });
  const { receipt } = await dispatch(made, [step("parser.txt", "two")]);
  assert.deepEqual([receipt.baseBranch, receipt.baseCommit], ["combined", combined]);

  const late = job(repo, "late-base", { base: "combined" });
  const moved = push(repo, "combined", { "writer.txt": "someone else's work\n" }, "origin/combined");
  const ignored = await dispatch(late, [step("parser.txt", "two")], { start: moved });
  assert.throws(() => importResult(ignored.request, ignored.receipt), new RegExp(`cloud branch started at ${moved} of combined, not the requested commit ${combined}`));
  assert.equal(repo.at(late.worktree, "status", "--porcelain"), "");
});

test("AC-107 kept commits arrive in order with their messages, files and dates, and evidence accepts them", async t => {
  const repo = repository(t);
  const made = job(repo, "keep");
  const start = repo.at(made.worktree, "rev-parse", "HEAD");
  const { receipt, request } = await dispatch(made, [
    step("parser.txt", "two", "Parse two\n\nThe parser reads one line today.\n\n# Not a comment"),
    step("image.bin", "\u0000\u0001binary", "Add the image"),
    clone => { repo.at(clone, "mv", "writer.txt", "renamed.txt"); repo.at(clone, "commit", "--quiet", "-m", "Rename the writer"); },
    clone => repo.at(clone, "commit", "--quiet", "--allow-empty", "-m", "Record the decision"),
  ]);
  const imported = importResult(request, receipt, { keep: true });
  assert.deepEqual(log(made, `${start}..HEAD`), ["Parse two", "Add the image", "Rename the writer", "Record the decision"]);
  assert.equal(repo.at(made.worktree, "log", "-1", "--format=%b", "HEAD~3"), "The parser reads one line today.\n\n# Not a comment");
  assert.deepEqual(log(made, `${start}..HEAD`, "%at"), log(made, `${start}..origin/${receipt.resultBranch}`, "%at"));
  assert.equal(repo.at(made.worktree, "rev-parse", "HEAD^{tree}"), repo.at(made.worktree, "rev-parse", `origin/${receipt.resultBranch}^{tree}`));
  assert.equal(repo.at(made.worktree, "status", "--porcelain"), "");
  const witness = JSON.parse(readFileSync(importWitnessPath(made.worktree), "utf8"));
  assert.deepEqual(witness.commits, imported.commits);
  assert.equal(witness.commits.at(-1).to, repo.at(made.worktree, "rev-parse", "HEAD"));
  assert.equal(cloudPrProblem(made.worktree, REVIEWED), null);
});

test("AC-107 kept commits whose evidence cannot be saved are taken back, and the import can be repeated", async t => {
  const repo = repository(t);
  const made = job(repo, "evidence");
  const { receipt, request } = await dispatch(made, [step("parser.txt", "two")]);
  const before = repo.at(made.worktree, "rev-parse", "HEAD");
  const gitRead = (worktree, args, options) => {
    if (args[0] === "diff" && args[1] === "--name-status") throw new Error("the disk is full");
    return git(worktree, args, options);
  };
  assert.throws(() => importResult(request, receipt, { keep: true, gitRead }), /the disk is full/);
  assert.equal(repo.at(made.worktree, "rev-parse", "HEAD"), before);
  assert.equal(repo.at(made.worktree, "status", "--porcelain"), "");
  assert.equal(existsSync(importWitnessPath(made.worktree)), false);
  assert.equal(importResult(request, receipt, { keep: true }).commits.length, 1);
});

test("AC-107 text that is not UTF-8 keeps its bytes in both kinds of import", async t => {
  const repo = repository(t);
  const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]);
  for (const keep of [false, true]) {
    const made = job(repo, `bytes-${keep}`);
    const { receipt, request } = await dispatch(made, [clone => {
      writeFileSync(path.join(clone, "parser.txt"), latin);
      repo.at(clone, "commit", "--quiet", "-am", "Use the old encoding");
    }]);
    importResult(request, receipt, { keep });
    assert.deepEqual(readFileSync(path.join(made.worktree, "parser.txt")), latin);
  }
});

test("AC-107 a commit that does not apply leaves the worktree as it was", async t => {
  const repo = repository(t);
  const made = job(repo, "conflict");
  const { receipt, request } = await dispatch(made, [step("writer.txt", "applies"), step("parser.txt", "two", "Change the parser")]);
  writeFileSync(path.join(made.worktree, "parser.txt"), "local\n");
  repo.at(made.worktree, "commit", "--quiet", "-am", "Local change");
  const before = ["HEAD", "HEAD^{tree}"].map(name => repo.at(made.worktree, "rev-parse", name));
  assert.throws(() => importResult(request, receipt, { keep: true }), /cloud commit [0-9a-f]{12} \(Change the parser\) did not apply, so nothing was imported/);
  assert.deepEqual(["HEAD", "HEAD^{tree}"].map(name => repo.at(made.worktree, "rev-parse", name)), before);
  assert.equal(repo.at(made.worktree, "status", "--porcelain"), "");
  assert.equal(readFileSync(path.join(made.worktree, "writer.txt"), "utf8"), "one\n");
  assert.equal(existsSync(importWitnessPath(made.worktree)), false);
});

test("AC-108 nothing sent names the operator, and imported commits carry the configured author", async t => {
  const repo = repository(t);
  const made = job(repo, "identity", { summary: `Ask ${OPERATOR.name}`, fleetBrief: `Reply to ${OPERATOR.email.toUpperCase()} or vibe test.` });
  repo.at(repo.checkout, "config", "vibe.cloudAuthor", "Release Bot <release@example.test>");
  const { receipt, sent, request } = await dispatch(made, [step("parser.txt", "two", `Parse two${FOOTER}`)]);
  assert.doesNotMatch(sent[0], /vibe[- ]test|@example\.com|Release Bot|release@/i);
  assert.match(sent[0], /Commit under the identity this environment already has/);
  assert.match(sent[0], /Fix the widget for the operator \(<operator email>\)/);
  const record = requireVibeSession(made.worktree, "ENG-123");
  assert.doesNotMatch(generateBrief(request, record) + dispatchBrief(request, record, `Ask ${OPERATOR.name}`), /vibe[- ]test/i);
  importResult(request, receipt, { keep: true });
  assert.equal(repo.at(made.worktree, "log", "-1", "--format=%an <%ae>|%cn <%ce>|%B"), "Release Bot <release@example.test>|Release Bot <release@example.test>|Parse two");
  assert.equal(cloudPrProblem(made.worktree, REVIEWED), null);
});

test("AC-130 an imported commit that credits an AI tool or skipped the hooks is imported with a warning for each", async t => {
  const repo = repository(t);
  const printed = capturePolicyStderr(t);
  const warned = async (slug, message, extra = {}, byGit = false) => {
    const before = printed().length;
    const made = job(repo, slug);
    const { receipt, sent, request } = await dispatch(made, [step("parser.txt", "two", message)]);
    assert.match(sent[0], /Let the repository's commit hooks run on every commit/);
    assert.match(sent[0], /no line that credits an AI tool/);
    const saved = { ...receipt, ...extra };
    writeFileSync(receiptPath(made.worktree, request.ticket), JSON.stringify(saved));
    if (byGit) {
      repo.at(made.worktree, "fetch", "--quiet", "origin", receipt.resultBranch);
      repo.at(made.worktree, "merge", "--quiet", "--ff-only", "FETCH_HEAD");
      importFromGit(request, saved, { commit: repo.at(made.worktree, "rev-parse", "HEAD"), confirm: true });
      assert.ok(existsSync(importWitnessPath(made.worktree)));
    } else assert.equal(importResult(request, saved, { keep: true }).commits.length, 1);
    return printed().slice(before).split("\n").filter(line => line.startsWith("Warning [CLOUD_RESULT_COMMIT]"));
  };
  const both = await warned("credited", `Parse two${FOOTER}`, { skippedHooks: "git commit --no-verify -m two" });
  assert.equal(both.length, 2);
  assert.match(both[0], /skipped the repository's hooks: git commit --no-verify -m two/);
  assert.match(both[1], /credits an AI tool: .*Co-Authored-By: /);
  assert.equal((await warned("by-git", `Parse two${FOOTER}`, { skippedHooks: "git commit --no-verify -m two" }, true)).length, 2);
  assert.deepEqual(await warned("clean", "Parse two"), []);
});

test("AC-108 kept messages lose tool attribution and keep what the change is about", () => {
  for (const [message, expected] of [
    [`Parse two${FOOTER}`, "Parse two"],
    ["Fix it (Claude Code)\n\nSigned-off-by: Cloud <c@example.test>", "Fix it"],
    ["[codex] Fix it\n\nWhy it matters.\n\nClaude-Session: https://claude.ai/code/session_1", "Fix it\n\nWhy it matters."],
    ["fix(codex): read the claude settings", "fix(codex): read the claude settings"],
    ["Paginate by cursor", "Paginate by cursor"],
    ["Co-authored-by: Claude <noreply@anthropic.com>", "Apply the cloud change"],
    ["codex: read the resume flag", "codex: read the resume flag"],
    ["Cursor: keep the caret after paste", "Cursor: keep the caret after paste"],
    ["devinfra: bump the runner", "devinfra: bump the runner"],
    ["Generated by codex, the report lists each run", "Generated by codex, the report lists each run"],
    ["Paginate by offset (cursor)\n\nCreated by cursor-based paging before.", "Paginate by offset (cursor)\n\nCreated by cursor-based paging before."],
    ["Fix the docs link https://claude.com/docs/hooks", "Fix the docs link https://claude.com/docs/hooks"],
    ["Parse two\n\nThis commit was made by Claude Code.\nWritten entirely by Codex\nCo-Authored-By Claude\nGenerated with Claude Sonnet 4.5 on a server", "Parse two"],
  ]) assert.equal(importedMessage(message), expected);
  const without = (text, name, exact) => withoutIdentity(text, "/unused", { name, email: "o@example.test" }, exact);
  assert.equal(without("octocat/widgets, git@octocat and octocat.", "octocat"), "octocat/widgets, git@octocat and the operator.", "a repository owner stays readable");
  assert.equal(without("Ask test about sam.ts. - npm test", "test", ["- npm test"]), "Ask the operator about sam.ts. - npm test", "a command is sent as written");
  assert.equal(without("edit sam.ts with sam.", "sam"), "edit sam.ts with the operator.");
  for (const written of ["@Dana Example", "_Dana Example_", "Dana Example/QA", "Dana Example-approved", "Dana\n  Example", "dana  example"]) assert.doesNotMatch(without(written, "Dana Example"), /dana|example/i, written);
});
