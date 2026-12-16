import assert from "node:assert/strict";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { launchDisjointHelper, disjointHelperResult } from "./codex-disjoint-helper.mjs";
import { git, makeHome } from "../../vibe/scripts/test-fixtures.mjs";

test("a disjoint Codex helper starts outside the ticket writer board and returns scoped evidence", async t => {
  const { root, home, cleanup } = makeHome("vibe-disjoint-");
  t.after(cleanup);
  const writer = path.join(root, "writer");
  const helper = path.join(root, "helper");
  const dir = path.join(root, "program");
  mkdirSync(dir);
  git(root, ["init", "--quiet", "--initial-branch=main", writer], home);
  git(writer, ["commit", "--quiet", "--allow-empty", "-m", "base"], home);
  git(writer, ["worktree", "add", "-b", "helper/proof", helper], home);
  const board = JSON.stringify({ writers: { main: { branch: "main", worktree: writer, tickets: ["ISS-9"] } } });
  writeFileSync(path.join(dir, "board.json"), board);
  writeFileSync(path.join(dir, "program.json"), JSON.stringify({ shape: "fleet" }));
  const input = { dir, name: "proof", owner: "main", worktree: helper, writerPaths: ["writer.ts"], allow: ["proof.ts"] };
  const refuse = () => assert.fail("an invalid scope must not connect to App Server");
  await assert.rejects(launchDisjointHelper({ ...input, allow: ["writer.ts"] }, refuse), /overlaps/);
  await assert.rejects(launchDisjointHelper({ ...input, worktree: writer }, refuse), /separate branch and worktree/);
  const launched = await launchDisjointHelper({ ...input, brief: "Run using fleet.sh program remote slot heavy owner dir" }, async claim => {
    assert.deepEqual(claim.allow, ["proof.ts"]);
    assert.equal(claim.validation?.status, "not-executed", "launch classifies the sandboxed remote check");
    return { threadId: "thread-1", turnId: "turn-1" };
  });
  assert.equal(launched.threadId, "thread-1");
  assert.equal(readFileSync(path.join(dir, "board.json"), "utf8"), board);
  const observed = async () => ({ thread: { cwd: helper }, turn: { status: "completed" }, items: [
    { type: "agentMessage", phase: "final_answer", text: "Inspection complete. Remote tests were not executed." },
    { type: "agentMessage", phase: "commentary", text: "This is not the report." },
  ] });
  writeFileSync(path.join(helper, "writer.ts"), "unexpected");
  await assert.rejects(disjointHelperResult(dir, "proof", observed), /outside its allowlist/);
  unlinkSync(path.join(helper, "writer.ts"));
  writeFileSync(path.join(helper, "proof.ts"), "expected proof");
  const evidence = await disjointHelperResult(dir, "proof", observed);
  assert.deepEqual(evidence.changed, ["proof.ts"]);
  assert.equal(evidence.finalMessage, "Inspection complete. Remote tests were not executed.");
  assert.equal(evidence.status, "completed");
  assert.equal(evidence.validation.status, "not-executed");
  const recorded = JSON.parse(readFileSync(path.join(dir, "disjoint-helpers", "proof", "result.json"), "utf8"));
  assert.equal(recorded.finalMessage, evidence.finalMessage);
  assert.equal(recorded.validation.status, "not-executed");
  assert.equal(readFileSync(path.join(dir, "board.json"), "utf8"), board);
});
