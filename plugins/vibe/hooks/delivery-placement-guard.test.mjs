import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { deliveryPlacementProblem } from "../lib/fleet-orchestrator/scripts/delivery-placement.mjs";
import { bindChat, chatBinding } from "../lib/fleet-orchestrator/scripts/chat-binding.mjs";
import { rememberBacklogProject, recordTicketProjectObservation } from "../../vibe/skills/vibe/scripts/ticket-project.mjs";
import { bindProvider, makeHome } from "../../vibe/skills/vibe/scripts/test-fixtures.mjs";

const STEP = fileURLToPath(new URL("./pre-tool-use.mjs", import.meta.url));
const BOARD = {
  units: { composer: { repo: "acme/widgets", writer: "current" }, "old-unit": { repo: "acme/widgets", closed: true }, other: { repo: "acme/other" } },
  writers: { current: { repo: "acme/widgets", pr: 42 } },
};

test("AC-020 the tracker issue tool requires a delivery destination or accounted unrelated work", async (t) => {
  const fixture = makeHome("issue-placement-guard-");
  const { root, home } = fixture;
  t.after(fixture.cleanup);
  const transcript = path.join(root, "events.jsonl");
  writeFileSync(transcript, JSON.stringify({ type: "user", message: { content: "Base directory for this skill: /cache/vibe/1.0.85/skills/fleet-orchestrator" } }) + "\n");
  writeFileSync(path.join(root, "board.json"), JSON.stringify(BOARD));
  const conversation = "issue-placement-fixture";
  const actor = { id: "a".repeat(8) + "-aaaa-aaaa-aaaa-" + "a".repeat(12), organizationId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb" };
  const project = { id: "cccccccc-cccc-cccc-cccc-cccccccccccc", organizationId: actor.organizationId, name: "Fixture backlog", slug: "PRO-9" };
  await rememberBacklogProject(actor, project, home);
  recordTicketProjectObservation(conversation, "identity", {}, actor, { home });
  const env = { ...process.env, HOME: home, FLEET_HOME: root, ...bindProvider(home, { conversation }) };
  const invoke = (content, type = "ISSUE") => {
    const event = { tool_name: "mcp__closedloop__create_document", cwd: root, transcript_path: transcript, session_id: conversation,
      tool_input: { type, content, projectId: project.id, repositorySelection: { primary: { fullName: "acme/widgets" } } } };
    const result = spawnSync(process.execPath, [STEP], { cwd: root, env, input: JSON.stringify(event), encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return result.stdout.trim() ? JSON.parse(result.stdout).hookSpecificOutput : null;
  };
  assert.match(invoke("Ticket body").permissionDecisionReason, /record one Delivery placement line/);
  assert.match(invoke("```markdown\nDelivery placement: unit composer\n```").permissionDecisionReason, /record one Delivery placement line/);
  assert.equal(invoke("Ticket body", "DOC"), null);
  assert.equal(invoke("Delivery placement: unit composer", "FEATURE"), null);
  assert.match(invoke("Delivery placement: unit old-unit").permissionDecisionReason, /not open/);
  assert.match(invoke("Delivery placement: unrelated: Independent.").permissionDecisionReason, /composer/);
  assert.equal(invoke("Delivery placement: unrelated: composer owns document creation; this changes the release tool."), null);
});

test("AC-020 existing open PR delivery cannot admit a duplicate fresh PR", () => {
  const base = { repository: "acme/widgets", board: BOARD, isOpenPullRequest: (repo, number) => repo === "acme/widgets" && number === "42" };
  const content = "Delivery placement: open PR #42";
  assert.equal(deliveryPlacementProblem({ ...base, content, operation: "issue" }), null);
  assert.match(deliveryPlacementProblem({ ...base, content, operation: "pull-request" }), /already takes this work/);
  assert.match(deliveryPlacementProblem({ ...base, content: "Delivery placement: unit composer", operation: "pull-request" }), /already delivers unit/);
  assert.match(deliveryPlacementProblem({ ...base, content: "Delivery placement: unit composer", operation: "pull-request", isOpenPullRequest: () => null }), /could not be verified/);
});

test("ISS-15294 an unrelated placement passes when no fleet board is readable; unit and open PR placements still need the board", (t) => {
  const fixture = makeHome("placement-unbound-");
  t.after(fixture.cleanup);
  for (const program of ["a", "b"]) {
    mkdirSync(path.join(fixture.root, "programs", program), { recursive: true });
    writeFileSync(path.join(fixture.root, "programs", program, "board.json"), "{}");
  }
  const base = { repository: "acme/widgets", operation: "issue", chat: "unbound-chat", env: { ...process.env, FLEET_HOME: fixture.root } };
  assert.equal(deliveryPlacementProblem({ ...base, content: "Delivery placement: unrelated: fixes the CLI and touches no unit" }), null);
  assert.match(deliveryPlacementProblem({ ...base, content: "Delivery placement: unit composer" }), /fleet board could not be read/);
  assert.match(deliveryPlacementProblem({ ...base, content: "Delivery placement: open PR #42", isOpenPullRequest: () => true }), /fleet board could not be read/);
  assert.match(deliveryPlacementProblem({ ...base, content: "Delivery placement: unrelated: none" }), /record one Delivery placement line/);
});

test("ISS-15204 delivery placement refusal shows every supported form", () => {
  const problem = deliveryPlacementProblem({ content: "Delivery placement: unrelated to composer", repository: "acme/widgets", board: BOARD });
  for (const form of ["Delivery placement: unit ", "Delivery placement: open PR #", "Delivery placement: unrelated: "]) {
    assert.ok(problem.includes(form), problem);
  }
});

test("a registered fleet writer checks its orchestrator's board without taking its binding", (t) => {
  const { root, home, cleanup } = makeHome("fleet-writer-placement-");
  t.after(cleanup);
  const dir = path.join(root, "programs", "program");
  const worktree = path.join(root, "checkout");
  mkdirSync(path.join(dir, "sessions"), { recursive: true });
  mkdirSync(path.join(root, "programs", "another"));
  mkdirSync(worktree);
  writeFileSync(path.join(root, "current"), "another\n");
  writeFileSync(path.join(dir, "board.json"), JSON.stringify({
    ...BOARD,
    writers: { ...BOARD.writers, worker: { worktree, where: "local", runtime: "codex" } },
  }));
  writeFileSync(path.join(dir, "sessions", "worker.json"), JSON.stringify({ threadId: "writer", cwd: worktree }));
  const env = { HOME: home, FLEET_HOME: root };
  bindChat("owner", root, "program", env);
  const input = { content: "Delivery placement: unrelated: composer changes UI; this changes release tooling.",
    repository: "acme/widgets", operation: "pull-request", worktree, env };
  assert.equal(deliveryPlacementProblem({ ...input, chat: "writer" }), null);
  assert.match(deliveryPlacementProblem({ ...input, chat: "other" }), /current fleet board could not be read/);
  assert.equal(chatBinding("writer", env), null);
  writeFileSync(path.join(root, "programs", "another", "board.json"), JSON.stringify({ units: {}, writers: {} }));
  bindChat("writer", root, "another", env);
  const overlapping = { ...input, content: "Delivery placement: unrelated: this changes release tooling." };
  assert.match(deliveryPlacementProblem({ ...overlapping, chat: "writer" }), /composer/);
  assert.equal(deliveryPlacementProblem({ ...input, chat: "writer" }), null);
  assert.equal(chatBinding("writer", env).program, "another");
  assert.equal(chatBinding("owner", env).program, "program");
  for (const invalid of ["unreadable program board", "null", '{"writers": []}', '{"units": {"composer": null}}']) {
    writeFileSync(path.join(dir, "board.json"), invalid);
    assert.match(deliveryPlacementProblem({ ...input, env: { HOME: home }, chat: "writer" }), /current fleet board could not be read/);
  }
});
