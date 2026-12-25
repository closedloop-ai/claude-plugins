import assert from "node:assert/strict";
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { git, mutationPreload, runNode, SYMPHONY_PATH_POLICY } from "../../vibe/scripts/test-fixtures.mjs";
import { bindProvider, nativeHomeFixture } from "../../vibe/scripts/test-fixtures.mjs";
import { seedAlignedDecisionTable, writeCheckoutFile as write } from "../../vibe/scripts/test-fixtures.mjs";
import { bindChat } from "../../../lib/fleet-orchestrator/scripts/chat-binding.mjs";
import { recordWorkerScope } from "../../../lib/vibe/scripts/worker-scope.mjs";

import { ALLOWLIST, CLAUDE_PLUGIN_POLICY, FOCUS_RING, HEX, HERE, INVENTORY, PATH_POLICY, RETIRED, SESSIONS, allowlist, setup } from "./handoff-inventory-test-support.mjs";

function useMasterDefault({ home, checkout, origin, worktree }) {
  git(checkout, ["branch", "-m", "master"], home);
  git(checkout, ["push", "origin", "master"], home);
  git(origin, ["symbolic-ref", "HEAD", "refs/heads/master"], home);
  git(checkout, ["push", "origin", "--delete", "main"], home);
  git(worktree, ["fetch", "--prune", "origin"], home);
  git(worktree, ["remote", "set-head", "origin", "-a"], home);
}

test("inventory honors exact ticket criteria for a live story retitle and a Playwright file retirement", (t) => {
  const story = "apps/storybook/stories/grid-table.stories.tsx";
  const spec = "packages/app/retired.spec.ts";
  const oldTitle = "Composites v2.0/Tables/Table Rows";
  const newTitle = "Composites v2.0/Tables/Accounts";
  const storyText = title => `const meta = { title: "${title}", tags: ["v2.0"] };\nexport default meta;\n`;
  const { home, worktree } = setup(t, "cited-retitle-and-retirement", {
    [story]: storyText(oldTitle),
    [spec]: 'import { test } from "@playwright/test";\ntest("old page renders", async ({ page }) => { await page.getByRole("heading").waitFor(); });\n',
  });
  const ticket = "ISS-16113";
  const run = (script, ...args) => runNode(script, ["--worktree", worktree, ...args], home);
  assert.equal(runNode(SESSIONS, ["touch", "--worktree", worktree, "--live-ticket", ticket], home).status, 0);
  const paths = runNode(path.resolve(HERE, "../../vibe/scripts/session-plan.mjs"), ["paths", "--worktree", worktree], home).json;
  mkdirSync(paths.root, { recursive: true });
  const content = `## Acceptance criteria\n1. Rename \`${story}\` to "${newTitle}".\n2. Retire the removed page and delete \`${spec}\`.\n`;
  writeFileSync(paths.liveTicketDocument, JSON.stringify({ slug: ticket, latestVersion: 1, version: { version: 1, content } }));
  writeFileSync(paths.liveTicket, content);
  write(worktree, story, storyText(newTitle));
  git(worktree, ["rm", "--quiet", spec], home);
  const retirement = runNode(RETIRED, ["record", "--worktree", worktree, "--path", spec, "--retired-by", ticket, "--covers", "Removed page"], home);
  assert.equal(retirement.status, 0, retirement.stderr);
  const inventory = () => run(INVENTORY, "--phase", "handoff").json;
  const uncited = inventory();
  assert.equal(uncited.blocking.existingStoryTitlesKept, false);
  assert.ok(uncited.diffRules.blocking.some(({ rule }) => rule === "retired-test-record"));
  for (const [file, criterion] of [[story, "AC-1"], [spec, "AC-2"]]) {
    const cited = runNode(SESSIONS, ["touch", "--worktree", worktree, "--cite-path", file, "--criterion", criterion], home);
    assert.equal(cited.status, 0, cited.stderr || JSON.stringify(cited.json));
  }
  const result = inventory();
  assert.equal(result.blocking.existingStoryTitlesKept, true);
  assert.equal(result.retitledStories[0].citation.criterion, "AC-1");
  assert.equal(result.retiredTests[0].citation.criterion, "AC-2");
  assert.ok(!result.diffRules.blocking.some(({ rule }) => rule === "retired-test-record"));
});

test("ISS-15204 requires a current exact criterion and a recorded operator authorization for each forbidden path", (t) => {
  const { home, worktree } = setup(t, "ruled-paths");
  const ticket = "ISS-15204";
  const chat = "ruling-chat";
  const fleet = path.join(home, "fleet");
  const program = path.join(fleet, "programs", "delivery");
  const rulings = path.join(program, "rulings.md");
  mkdirSync(program, { recursive: true });
  bindChat(chat, fleet, "delivery", { HOME: home });
  const env = { CODEX_THREAD_ID: chat, CLAUDE_CODE_SESSION_ID: "", ...nativeHomeFixture(home) };
  const run = (script, args) => runNode(script, args, home, env);
  const file = ".github/workflows/ci.yml";
  const sibling = ".github/workflows/sibling.yml";
  const unrelated = ".github/workflows/unrelated.yml";
  const criterion = "Edit both `" + file + "` and `" + sibling + "`.";
  const content = "## Acceptance criteria\n- [ ] " + criterion + "\n";
  assert.equal(run(SESSIONS, ["touch", "--worktree", worktree, "--live-ticket", ticket]).status, 0);
  const evidence = run(path.resolve(HERE, "../../vibe/scripts/session-plan.mjs"), ["paths", "--worktree", worktree]).json;
  mkdirSync(evidence.root, { recursive: true });
  function saveTicket(version, body) {
    writeFileSync(evidence.liveTicketDocument, JSON.stringify({ slug: ticket, latestVersion: version, version: { version, content: body } }));
    writeFileSync(evidence.liveTicket, body);
  }
  saveTicket(2, content);
  for (const candidate of [file, sibling]) {
    const result = run(SESSIONS, ["touch", "--worktree", worktree, "--cite-path", candidate, "--criterion", "AC-1"]);
    assert.equal(result.status, 0, result.json?.error);
  }
  for (const candidate of [file, sibling, unrelated]) write(worktree, candidate, "on: pull_request\n");
  const inventory = (...more) => run(INVENTORY, ["--phase", "pull-request", "--worktree", worktree, ...more]).json;
  const denied = (more = []) => inventory(...more).forbidden.map(({ path }) => path);
  const operatorLine = (scope) => `- Ruling 2026-12-07 (operator message: chat 11:30 UTC): "${scope}"\n`;
  const directive = (candidate) => `Authorize path: ${ticket} AC-1 ${candidate}`;
  const all = [file, sibling, unrelated];
  writeFileSync(rulings, operatorLine(directive(unrelated)));
  assert.deepEqual(denied(), all, "operator authorization alone does not cover a file missing from the criterion");
  writeFileSync(rulings, `- Ruling 2026-12-07 (orchestrator): "${directive(file)}"\n`);
  assert.deepEqual(denied(), all, "orchestrator directions do not count as operator authorization");
  const candidate = path.join(home, "rulings.md");
  writeFileSync(candidate, operatorLine(directive(file)));
  assert.deepEqual(denied(["--rulings", candidate]), all, "the caller cannot supply its own authority");
  writeFileSync(rulings, operatorLine(directive(file)));
  assert.deepEqual(denied(), all, "a formatted line in the program cannot substitute for a verified reply");
  writeFileSync(rulings, "# Rulings\n");
  const transcript = path.join(home, ".codex", "sessions", `rollout-2026-12-07-${chat}.jsonl`);
  mkdirSync(path.dirname(transcript), { recursive: true });
  writeFileSync(transcript, JSON.stringify({ type: "session_meta", payload: { id: chat } }) + "\n");
  const questions = path.resolve(HERE, "../../vibe/scripts/session-questions.mjs");
  const ask = run(questions, ["ask", "--key", "path", "--question", `Authorize ${ticket} to modify ${file}?`,
    "--default", "keep the path protected", "--deadline-minutes", "5", "--transcript", transcript]);
  assert.equal(ask.status, 0, ask.json.error);
  assert.equal(ask.json.ask, true, ask.json.reason);
  writeFileSync(transcript, JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: `Question: path\n${directive(file)}` } }) + "\n", { flag: "a" });
  const record = run(questions, ["record-ruling", "--key", "path", "--ticket", ticket, "--answer", directive(file)]);
  assert.equal(record.status, 0, record.json.error);
  assert.deepEqual(denied(), all, "a verified reply cannot turn two matching local ticket copies into a live read");
  const worker = "ticket-reader";
  const workerTranscript = path.join(home, ".claude", "projects", "fixture", `${worker}.jsonl`);
  mkdirSync(path.dirname(workerTranscript), { recursive: true });
  recordWorkerScope(worker, worktree, home, new Date(), "vibe-ticket-worker");
  bindProvider(home, { conversation: worker });
  const call = "toolu_ticket";
  const tool = "mcp__closedloop__get_document";
  const input = { documentId: ticket, includeContent: true };
  const doc = JSON.parse(readFileSync(evidence.liveTicketDocument, "utf8"));
  const toolResult = [{ type: "text", text: JSON.stringify(doc) }];
  const hook = { hook_event_name: "PostToolUse", cwd: worktree, session_id: worker, transcript_path: workerTranscript,
    tool_use_id: call, tool_name: tool, tool_input: input, tool_response: toolResult };
  const observed = spawnSync(process.execPath, [path.resolve(HERE, "../../../hooks/post-tool-use.mjs")],
    { cwd: worktree, env: { ...process.env, HOME: home, CODEX_THREAD_ID: "", CLAUDE_CODE_SESSION_ID: worker },
      input: JSON.stringify(hook), encoding: "utf8" });
  assert.equal(observed.status, 0, observed.stderr);
  assert.deepEqual(denied(), all, "a hook pointer without a native tool result does not count");
  writeFileSync(workerTranscript, [
    { type: "assistant", sessionId: worker, message: { role: "assistant", content: [{ type: "tool_use", id: call, name: tool, input }] } },
    { type: "user", sessionId: worker, message: { role: "user", content: [{ type: "tool_result", tool_use_id: call, content: toolResult }] } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const accepted = inventory();
  assert.deepEqual(accepted.forbidden.map(({ path }) => path), [sibling, unrelated]);
  assert.deepEqual(accepted.pathCitations.map(({ path }) => path), [file]);
  assert.ok(accepted.pathCitationEvidence.some(({ path: entry }) => entry.includes("/verified-path-rulings/")));
  assert.ok(accepted.pathCitationEvidence.some(({ path: entry }) => entry.endsWith("/observed-tracker-read.json")));
  const gate = path.resolve(HERE, "../../../lib/handoff/scripts/handoff-gate-check.mjs");
  const gateScript = `
    import { gatePath, handoffGateProblem, resolvePrBase } from ${JSON.stringify(gate)};
    import { sourceIdentity } from ${JSON.stringify(path.resolve(HERE, "../../../lib/vibe/scripts/tested-head.mjs"))};
    import { evidenceFingerprint } from ${JSON.stringify(path.resolve(HERE, "../../../lib/handoff/scripts/handoff-evidence.mjs"))};
    import { passingReviewReceipts } from ${JSON.stringify(path.join(HERE, "handoff-review-test-fixture.mjs"))};
    import { readFileSync, writeFileSync } from 'node:fs';
    import { execFileSync } from 'node:child_process';
    const [worktree, data] = process.argv.slice(1);
    const { pathCitations, pathCitationEvidence } = JSON.parse(data);
    const tracker = pathCitationEvidence.find(({ path }) => path.endsWith('/observed-tracker-read.json'));
    const { observedAt } = JSON.parse(readFileSync(tracker.path, 'utf8'));
    const bodyFile = gatePath(worktree) + '.body';
    writeFileSync(bodyFile, 'PR body\\n');
    const branch = execFileSync('git', ['branch', '--show-current'], { cwd: worktree, encoding: 'utf8' }).trim();
    writeFileSync(gatePath(worktree), JSON.stringify({ branch, inventoryPassed: true, prBodyPassed: true, prEvidencePassed: true, reviewPassed: true,
      source: sourceIdentity(worktree), base: resolvePrBase(worktree, 'main'), evidence: { body: evidenceFingerprint(bodyFile) },
      receipts: passingReviewReceipts(worktree).map(file => evidenceFingerprint(file)), pathCitations, pathCitationEvidence }));
    const check = () => handoffGateProblem(worktree, { base: 'main', bodyFile });
    const fresh = check();
    Date.now = () => observedAt + 31 * 60_000;
    console.log(JSON.stringify({ fresh, expired: check() }));
  `;
  const published = spawnSync(process.execPath, ["--input-type=module", "-e", gateScript, worktree, JSON.stringify(accepted)],
    { env: { ...process.env, HOME: home, ...env }, encoding: "utf8" });
  assert.equal(published.status, 0, published.stderr);
  const verdict = JSON.parse(published.stdout);
  assert.equal(verdict.fresh, null);
  assert.match(verdict.expired, /current tracker read/);
  saveTicket(3, "## Acceptance criteria\n- [ ] Edit `" + sibling + "`.\n");
  assert.deepEqual(denied(), all, "stale criteria cannot authorize an otherwise protected change");
});

test("a root manifest citation is verified from the session and ticket", (t) => {
  const { home, worktree } = setup(t, "cited-manifest", { "package.json": "{}\n" });
  const scripts = path.resolve(HERE, "../../vibe/scripts");
  const ticket = "ISS-123";
  const criterion = "Update the root `package.json` scripts.";
  const body = "## Acceptance criteria\n- [ ] " + criterion + "\n";
  assert.equal(runNode(SESSIONS, ["touch", "--worktree", worktree, "--live-ticket", ticket], home).status, 0);
  const evidence = runNode(path.join(scripts, "session-plan.mjs"), ["paths", "--worktree", worktree], home).json;
  mkdirSync(evidence.root, { recursive: true });
  const document = evidence.liveTicketDocument;
  const saveRead = (slug, content) => {
    writeFileSync(document, JSON.stringify({ slug, latestVersion: 2, version: { version: 2, content } }));
    writeFileSync(evidence.liveTicket, content);
  };
  saveRead(ticket, body);
  write(worktree, "package.json", '{"scripts":{}}\n');
  const inventory = (...args) => runNode(INVENTORY, ["--phase", "pull-request", "--worktree", worktree, ...args], home).json;
  const rejected = () => assert.deepEqual(inventory().outsideAllowed.map(file => file.path), ["package.json"]);
  rejected();
  const input = path.join(home, "card.json");
  const cite = { path: "package.json", cites: "AC-1" };
  const card = { version: 1, criteria: [{ id: "AC-1", text: criterion, source: ticket, evidence: "test" }],
    plan: { summary: "Deliver root scripts", ownerFiles: ["package.json"], justifications: [cite] } };
  writeFileSync(input, JSON.stringify(card));
  assert.equal(runNode(path.join(scripts, "spec-card.mjs"), ["save", "--stage", "locked", "--worktree", worktree, input], home).status, 0);
  const accepted = inventory();
  assert.deepEqual(accepted.outsideAllowed, []);
  assert.equal(accepted.blocking.forbiddenPaths, true);
  const [entry] = accepted.pathCitations;
  assert.deepEqual([entry.ticket, entry.criterion, entry.path], [ticket, "AC-1", "package.json"]);
  const prs = path.join(home, "prs.json");
  writeFileSync(prs, "[]");
  writeFileSync(evidence.prBody, "Change package scripts.\n");
  const check = () => inventory("--body", evidence.prBody, "--prs-json", prs).prBodyProblems;
  assert.ok(!check().some(problem => problem.includes(entry.disclosure)));
  saveRead("ISS-124", body);
  rejected();
  saveRead(ticket, "## Acceptance criteria\n- [ ] A different criterion.\n");
  rejected();
  saveRead(ticket, "## Acceptance criteria\nNo criteria yet.\n");
  rejected();
  const citePath = (file, id) => runNode(SESSIONS, ["touch", "--worktree", worktree, "--cite-path", file, "--criterion", id], home);
  const intake = (...paths) => runNode(path.join(scripts, "dist/scope-intake.mjs"), [
    "--worktree", worktree, "--phase", "pull-request", ...paths.flatMap(file => ["--path", file]),
  ], home).json;
  assert.equal(citePath("package.json", "AC-5").status, 1);
  saveRead(ticket, "## Acceptance criteria\n1. Edit package.json.\n1. Edit a different file.\n");
  assert.equal(citePath("package.json", "AC-1").status, 1);
  saveRead(ticket, "## Acceptance criteria\n<!--\n1. Edit package.json.\n-->\n");
  assert.equal(citePath("package.json", "AC-1").status, 1);
  for (const text of ["Use apps/package.json", "Use package.json.bak", "Use *.json",
    "Use package.json*", "Use pnpm docker:ensure", "Use <package.json> as a placeholder"]) {
    saveRead(ticket, "## Acceptance criteria\n1. " + text + "\n");
    assert.equal(citePath("package.json", "AC-1").status, 1, text);
  }
  saveRead(ticket, "## Acceptance criteria\n1. Publish scripts from package.json.\n2. Edit AGENTS.md.\n");
  assert.equal(citePath("package.json", "AC-1").status, 0);
  assert.equal(citePath("AGENTS.md", "AC-2").status, 0);
  const planned = intake("package.json", "AGENTS.md", "apps/app/page.tsx", "untouched.txt");
  assert.deepEqual(planned.allowed, ["apps/app/page.tsx", "package.json"]);
  assert.deepEqual(planned.forbidden, ["AGENTS.md"]);
  assert.deepEqual(planned.outsideAllowed, ["untouched.txt"]);
  const sessionCitation = inventory().pathCitations[0];
  assert.equal(sessionCitation.source, "session");
  assert.equal(sessionCitation.text, "Publish scripts from package.json.");
  writeFileSync(evidence.liveTicket, "## Acceptance criteria\n1. Use different scripts.\n");
  rejected();
});


test("AC-019 build inventory reports when the table cannot advance to handoff", (t) => {
  const { home, worktree } = setup(t, "stale-table");
  const table = seedAlignedDecisionTable(worktree);
  const verified = readFileSync(table, "utf8");
  write(worktree, "apps/app/page.tsx", "export const page = 2;\n");
  writeFileSync(table, verified.replace("- Checked the fixture behavior.", "(post-implementation)"));
  const build = runNode(INVENTORY, ["--worktree", worktree, "--phase", "build"], home);
  assert.equal(build.json.decisionTableReadyForHandoff, false);
  assert.match(build.json.decisionTableProblems.join("\n"), /Verification Findings is empty/);
  const blocked = runNode(INVENTORY, ["--worktree", worktree, "--phase", "handoff"], home);
  assert.equal(blocked.json.blocking.decisionTablesCurrent, false);
  writeFileSync(table, verified);
  const reconciled = runNode(INVENTORY, ["--worktree", worktree, "--phase", "handoff"], home);
  assert.equal(reconciled.json.blocking.decisionTablesCurrent, true);
});

test("target repository declaration admits claude-plugins source, tools, evals, changelog and docs", (t) => {
  const { home, worktree } = setup(t, "claude-paths", { [PATH_POLICY]: CLAUDE_PLUGIN_POLICY }, {
    repoName: "claude-plugins", remoteUrl: "git@github.com:closedloop-ai/claude-plugins.git", declared: false,
  });
  const paths = ["plugins/vibe/skills/handoff/scripts/handoff-inventory.mjs", "tools/vibe-workers/src/claude-worker.ts",
    "evals/vibe/case.md", "CHANGELOG.md", "docs/vibe.md"];
  for (const file of paths) write(worktree, file, "changed\n");
  const result = runNode(INVENTORY, ["--worktree", worktree, "--phase", "pull-request"], home);
  assert.equal(result.json.blocking.forbiddenPaths, true, JSON.stringify(result.json));
  assert.equal(result.json.pathPolicyFile, PATH_POLICY);
  assert.equal(result.json.pathPolicySource.kind, "base");
  assert.deepEqual(result.json.forbidden, []);
  assert.deepEqual(result.json.outsideAllowed, []);
  write(worktree, "plugins/vibe/AGENTS.md", "changed\n");
  const blocked = runNode(INVENTORY, ["--worktree", worktree, "--phase", "pull-request"], home);
  assert.equal(blocked.json.blocking.forbiddenPaths, false);
  assert.deepEqual(blocked.json.forbidden, [{ path: "plugins/vibe/AGENTS.md", status: "A" }]);
});

test("the claude-plugins handoff exception admits only edits to its existing root AGENTS.md", (t) => {
  // Existing repositories can still carry the older declaration without a root instruction allowance.
  const legacyPolicy = JSON.parse(CLAUDE_PLUGIN_POLICY);
  legacyPolicy.allowedFiles = legacyPolicy.allowedFiles.filter((file) => file !== "AGENTS.md");
  const { home, origin, worktree } = setup(t, "root-instructions", {
    [PATH_POLICY]: JSON.stringify(legacyPolicy),
    "AGENTS.md": "Root instructions\n",
    "CLAUDE.md": "Load AGENTS.md\n",
    "plugins/vibe/AGENTS.md": "Nested instructions\n",
  }, { repoName: "claude-plugins", remoteUrl: "git@github.com:closedloop-ai/claude-plugins.git", declared: false });
  git(worktree, ["config", "vibe.baseRef", "main"], home);
  write(worktree, "AGENTS.md", "Root instructions, edited\n");
  const inventory = (phase = "pull-request") => runNode(INVENTORY, ["--worktree", worktree, "--phase", phase], home).json;
  write(worktree, PATH_POLICY, JSON.stringify({ ...legacyPolicy, allowedFiles: [...legacyPolicy.allowedFiles, "AGENTS.md"] }));
  for (const phase of ["handoff", "pull-request"]) {
    const result = inventory(phase);
    assert.equal(result.blocking.forbiddenPaths, true, JSON.stringify(result.forbidden));
    assert.deepEqual(result.outsideAllowed, []);
  }

  for (const file of ["CLAUDE.md", "plugins/vibe/AGENTS.md", "plugins/vibe/CLAUDE.md", "AGENTS.override.md", ".github/workflows/ci.yml"]) {
    write(worktree, file, "Still protected\n");
  }
  const blocked = inventory();
  assert.equal(blocked.blocking.forbiddenPaths, false);
  assert.deepEqual(blocked.forbidden.map(({ path }) => path).sort(), [
    ".github/workflows/ci.yml", "AGENTS.override.md", "CLAUDE.md", "plugins/vibe/AGENTS.md", "plugins/vibe/CLAUDE.md",
  ]);
  unlinkSync(path.join(worktree, "AGENTS.md"));
  assert.ok(inventory().forbidden.some(({ path, status }) => path === "AGENTS.md" && status === "D"));

  write(worktree, "AGENTS.md", "Root instructions, edited\n");
  const otherRemote = "git@github.com:example/claude-plugins.git";
  git(worktree, ["config", `url.${origin}.insteadOf`, otherRemote], home);
  git(worktree, ["config", "remote.origin.url", otherRemote], home);
  assert.ok(inventory().forbidden.some(({ path, status }) => path === "AGENTS.md" && status === "M"));
});

test("root declaration uses the verified origin default when the captured base lacks one", (t) => {
  const { home, checkout, worktree } = setup(t, "claude-root-rollout", {}, {
    repoName: "claude-plugins", declared: false,
  });
  write(worktree, "plugins/vibe/skills/handoff/scripts/allowed.mjs", "export {};");
  write(checkout, PATH_POLICY, CLAUDE_PLUGIN_POLICY);
  git(checkout, ["add", PATH_POLICY], home);
  git(checkout, ["commit", "-m", "Declare root handoff paths"], home);
  git(checkout, ["push", "origin", "main"], home);
  git(worktree, ["fetch", "origin", "main"], home);
  const result = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(result.json.blocking.forbiddenPaths, true, JSON.stringify(result.json));
  assert.equal(result.json.pathPolicyFile, PATH_POLICY);
  assert.equal(result.json.pathPolicySource.kind, "origin-default");
  assert.deepEqual(result.json.forbidden, []);
  assert.deepEqual(result.json.outsideAllowed, []);
});

test("added, modified and deleted root declarations cannot self-authorize", (t) => {
  const declared = setup(t, "claude-root-edit", { [PATH_POLICY]: CLAUDE_PLUGIN_POLICY }, {
    repoName: "claude-plugins", declared: false,
  });
  const { home, worktree } = declared;
  const expanded = JSON.stringify({ ...JSON.parse(CLAUDE_PLUGIN_POLICY), allowedPrefixes: ["plugins/", "tools/", "evals/", "docs/", "rogue/"] });
  write(worktree, PATH_POLICY, expanded);
  write(worktree, "rogue/escape.ts", "export {};");
  const modified = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(modified.json.blocking.forbiddenPaths, false);
  assert.deepEqual(modified.json.forbidden, [{ path: PATH_POLICY, status: "M" }]);
  assert.deepEqual(modified.json.outsideAllowed, [{ path: "rogue/escape.ts", status: "A" }]);
  git(worktree, ["rm", "-f", "-q", PATH_POLICY], home);
  const deleted = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(deleted.json.blocking.forbiddenPaths, false);
  assert.deepEqual(deleted.json.forbidden, [{ path: PATH_POLICY, status: "D" }]);

  const undeclared = setup(t, "claude-root-add", {}, {
    repoName: "claude-plugins", declared: false,
  });
  write(undeclared.worktree, PATH_POLICY, CLAUDE_PLUGIN_POLICY);
  write(undeclared.worktree, "plugins/vibe/allowed.mjs", "export {};");
  const added = runNode(INVENTORY, ["--worktree", undeclared.worktree], undeclared.home);
  assert.equal(added.json.blocking.forbiddenPaths, false);
  assert.equal(added.json.pathPolicySource.kind, "built-in-default", "the default applies while the declaration is only being added");
  assert.deepEqual(added.json.forbidden, [{ path: PATH_POLICY, status: "A" }]);
});

test("a sole nested declaration fails closed and names the required root location", (t) => {
  const { home, worktree } = setup(t, "nested-only-policy", {
    "plugins/vibe/vibe-handoff-paths.json": CLAUDE_PLUGIN_POLICY,
  }, { repoName: "claude-plugins", declared: false });
  write(worktree, "plugins/vibe/allowed.mjs", "export {};\n");
  const result = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(result.json.blocking.forbiddenPaths, false);
  assert.equal(result.json.pathPolicyFile, "plugins/vibe/vibe-handoff-paths.json");
  assert.match(result.json.pathPolicyProblem, /repository root.*vibe-handoff-paths\.json|vibe-handoff-paths\.json.*repository root/);
});

test("a root declaration alongside a nested declaration fails closed as a duplicate", (t) => {
  const { home, worktree } = setup(t, "root-and-nested-policy", {
    [PATH_POLICY]: CLAUDE_PLUGIN_POLICY,
    "plugins/vibe/vibe-handoff-paths.json": CLAUDE_PLUGIN_POLICY,
  }, { repoName: "claude-plugins", declared: false });
  write(worktree, "plugins/vibe/allowed.mjs", "export {};\n");
  const result = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(result.json.blocking.forbiddenPaths, false);
  assert.match(result.json.pathPolicyProblem, /found 2/);
});

// Operator ruling, 2026-11-11: with no declaration the built-in default applies (no protected path classes).
test("with no target declaration the built-in default admits every path, and an unverifiable default branch still fails closed", (t) => {
  const { root, home, worktree } = setup(t, "undeclared-paths", {}, { declared: false });
  write(worktree, "apps/app/page.tsx", "export const page = 2;\n");
  const result = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(result.json.blocking.forbiddenPaths, true);
  assert.equal(result.json.pathPolicyProblem, undefined);
  assert.equal(result.json.pathPolicyFile, null);
  assert.equal(result.json.pathPolicySource.kind, "built-in-default");
  assert.deepEqual(result.json.outsideAllowed, []);
  git(worktree, ["remote", "set-url", "origin", path.join(root, "missing-origin.git")], home);
  const unavailable = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(unavailable.status, 1);
  assert.match(unavailable.json.error, /Cannot verify.*vibe-handoff-paths\.json/);
});

test("an undeclared non-main default branch is checked before the built-in default applies", (t) => {
  const fixture = setup(t, "master-undeclared", {}, { declared: false });
  const { home, worktree } = fixture;
  useMasterDefault(fixture);
  write(worktree, "apps/app/page.tsx", "export const page = 2;\n");
  const result = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(result.json.blocking.forbiddenPaths, true);
  assert.equal(result.json.pathPolicySource.kind, "built-in-default");
});

test("a declared non-main default branch allows its repository paths", (t) => {
  const fixture = setup(t, "master-declared");
  const { home, worktree } = fixture;
  useMasterDefault(fixture);
  write(worktree, "apps/app/page.tsx", "export const page = 2;\n");
  const result = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(result.json.blocking.forbiddenPaths, true, JSON.stringify(result.json));
  git(worktree, ["config", "vibe.baseRef", "master"], home);
  git(worktree, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], home);
  const configured = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(configured.json.blocking.forbiddenPaths, true, JSON.stringify(configured.json));
});

test("a pre-declaration session reads the fetched default branch policy after its base lacks one", (t) => {
  const { home, checkout, worktree } = setup(t, "declaration-rollout", {}, { declared: false });
  write(worktree, "apps/app/page.tsx", "export const page = 2;\n");
  write(checkout, "vibe-handoff-paths.json", SYMPHONY_PATH_POLICY);
  git(checkout, ["add", "vibe-handoff-paths.json"], home);
  git(checkout, ["commit", "-m", "Declare unchanged handoff paths"], home);
  git(checkout, ["push", "origin", "main"], home);
  git(worktree, ["fetch", "origin", "main"], home);
  const result = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(result.json.blocking.forbiddenPaths, true, JSON.stringify(result.json));
  assert.equal(result.json.pathPolicySource.kind, "origin-default");
  assert.equal(result.json.pathPolicySource.commit, git(worktree, ["rev-parse", "origin/main"], home));
  git(worktree, ["update-ref", "refs/remotes/origin/main", result.json.baseCommit], home);
  const staleTrackingRef = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(staleTrackingRef.status, 1);
  assert.match(staleTrackingRef.json.error, /fetched origin\/main does not match the remote's advertised HEAD/);
  git(worktree, ["config", "vibe.baseRef", "main"], home);
  const staleFallback = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(staleFallback.json.blocking.forbiddenPaths, false);
  assert.match(staleFallback.json.pathPolicyProblem, /does not match the remote's advertised HEAD/);
});

test("ISS-16226 AC-106 a session started from another branch lists only its own changes", (t) => {
  const { home, checkout, worktree } = setup(t, "session-base");
  git(checkout, ["checkout", "-b", "combined"], home);
  write(checkout, "apps/app/combined.tsx", "export const combined = 1;\n");
  git(checkout, ["add", "."], home);
  git(checkout, ["commit", "-m", "Someone else's part"], home);
  git(checkout, ["push", "origin", "combined"], home);
  git(worktree, ["fetch", "origin", "combined"], home);
  git(worktree, ["merge", "--ff-only", "origin/combined"], home);
  write(worktree, "apps/app/own.tsx", "export const own = 1;\n");
  const touched = runNode(SESSIONS, ["touch", "--worktree", worktree, "--base", "combined"], home);
  assert.equal(touched.status, 0, touched.stderr);
  const result = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(result.json.baseCommit, git(worktree, ["rev-parse", "origin/combined"], home), JSON.stringify(result.json).slice(0, 400));
  assert.deepEqual(result.json.changedFiles.map(file => file.path ?? file), ["apps/app/own.tsx"]);
});

test("a nondefault comparison base cannot supply fallback policy", (t) => {
  const { home, checkout, worktree } = setup(t, "nondefault-policy", {}, { declared: false });
  write(checkout, "vibe-handoff-paths.json", SYMPHONY_PATH_POLICY);
  git(checkout, ["add", "vibe-handoff-paths.json"], home);
  git(checkout, ["commit", "-m", "Declare default branch policy"], home);
  git(checkout, ["push", "origin", "main"], home);
  git(checkout, ["checkout", "-b", "preview"], home);
  write(checkout, "vibe-handoff-paths.json", CLAUDE_PLUGIN_POLICY);
  git(checkout, ["add", "vibe-handoff-paths.json"], home);
  git(checkout, ["commit", "-m", "Add divergent preview policy"], home);
  git(checkout, ["push", "origin", "preview"], home);
  git(worktree, ["fetch", "origin", "main", "preview"], home);
  git(worktree, ["config", "vibe.baseRef", "preview"], home);
  write(worktree, "tools/rogue.ts", "export {};\n");
  const result = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(result.json.blocking.forbiddenPaths, false);
  assert.deepEqual(result.json.outsideAllowed, [{ path: "tools/rogue.ts", status: "A" }]);
  assert.equal(result.json.pathPolicySource.kind, "origin-default");
  assert.equal(result.json.pathPolicySource.commit, git(worktree, ["rev-parse", "origin/main"], home));
  git(worktree, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/preview"], home);
  const repointed = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(repointed.json.blocking.forbiddenPaths, false);
  assert.deepEqual(repointed.json.outsideAllowed, [{ path: "tools/rogue.ts", status: "A" }]);
  assert.equal(repointed.json.pathPolicySource.commit, git(worktree, ["rev-parse", "origin/main"], home));
});

test("an unconfigured comparison base ignores a locally repointed origin HEAD", (t) => {
  const { home, checkout, worktree } = setup(t, "repointed-comparison", {}, { declared: false });
  const oldBase = git(worktree, ["rev-parse", "HEAD"], home);
  write(checkout, "vibe-handoff-paths.json", SYMPHONY_PATH_POLICY);
  git(checkout, ["add", "vibe-handoff-paths.json"], home);
  git(checkout, ["commit", "-m", "Declare default policy"], home);
  git(checkout, ["push", "origin", "main"], home);
  git(checkout, ["checkout", "-b", "preview", oldBase], home);
  write(checkout, "vibe-handoff-paths.json", CLAUDE_PLUGIN_POLICY);
  git(checkout, ["add", "vibe-handoff-paths.json"], home);
  git(checkout, ["commit", "-m", "Declare permissive preview policy"], home);
  git(checkout, ["push", "origin", "preview"], home);
  git(worktree, ["fetch", "origin", "main", "preview"], home);
  git(worktree, ["merge", "--ff-only", "origin/preview"], home);
  git(worktree, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/preview"], home);
  write(worktree, "tools/rogue.ts", "export {};\n");
  const result = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(result.json.baseCommit, oldBase);
  assert.equal(result.json.blocking.forbiddenPaths, false);
  assert.deepEqual(result.json.outsideAllowed, [{ path: "tools/rogue.ts", status: "A" }]);
  assert.equal(result.json.pathPolicySource.commit, git(worktree, ["rev-parse", "origin/main"], home));
});

test("remote default verification pins one commit despite a tracking-ref swap", (t) => {
  const { root, home, checkout, worktree } = setup(t, "tracking-ref-race", {}, { declared: false });
  const oldBase = git(worktree, ["rev-parse", "HEAD"], home);
  write(checkout, "vibe-handoff-paths.json", SYMPHONY_PATH_POLICY);
  git(checkout, ["add", "vibe-handoff-paths.json"], home);
  git(checkout, ["commit", "-m", "Declare default policy"], home);
  git(checkout, ["push", "origin", "main"], home);
  const defaultSha = git(worktree, ["rev-parse", "origin/main"], home);
  git(checkout, ["checkout", "-b", "preview", oldBase], home);
  write(checkout, "vibe-handoff-paths.json", CLAUDE_PLUGIN_POLICY);
  git(checkout, ["add", "vibe-handoff-paths.json"], home);
  git(checkout, ["commit", "-m", "Declare permissive preview policy"], home);
  git(checkout, ["push", "origin", "preview"], home);
  git(worktree, ["fetch", "origin", "main", "preview"], home);
  git(worktree, ["merge", "--ff-only", "origin/preview"], home);
  const previewSha = git(worktree, ["rev-parse", "origin/preview"], home);
  const refFile = path.join(git(checkout, ["rev-parse", "--absolute-git-dir"], home), "refs/remotes/origin/main");
  mkdirSync(path.dirname(refFile), { recursive: true });
  const preload = path.join(root, "swap-tracking-ref.mjs");
  writeFileSync(preload, `import childProcess from 'node:child_process';\nimport { writeFileSync } from 'node:fs';\nimport { syncBuiltinESMExports } from 'node:module';\nconst original = childProcess.execFileSync;\nlet swapped = false;\nchildProcess.execFileSync = function(command, args, ...rest) {\n  const result = original(command, args, ...rest);\n  if (!swapped && command === 'git' && JSON.stringify(args) === JSON.stringify(['rev-parse', 'refs/remotes/origin/main'])) {\n    swapped = true; writeFileSync(${JSON.stringify(refFile)}, ${JSON.stringify(`${previewSha}\n`)});\n  }\n  return result;\n};\nsyncBuiltinESMExports();\n`);
  write(worktree, "tools/rogue.ts", "export {};\n");
  const run = spawnSync(process.execPath, ["--import", preload, INVENTORY, "--worktree", worktree],
    { encoding: "utf8", env: { ...process.env, HOME: home } });
  assert.equal(run.status, 1, run.stdout || run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(result.baseCommit, oldBase);
  assert.equal(result.pathPolicySource.commit, defaultSha);
  assert.deepEqual(result.outsideAllowed, [{ path: "tools/rogue.ts", status: "A" }]);
});

test("symphony declaration retains the old allowed and forbidden decisions", (t) => {
  const { home, worktree } = setup(t, "symphony-declared", {
    "vibe-handoff-paths.json": SYMPHONY_PATH_POLICY,
  });
  write(worktree, "apps/app/page.tsx", "export const page = 2;\n");
  const allowed = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(allowed.json.blocking.forbiddenPaths, true, JSON.stringify(allowed.json));
  write(worktree, "scripts/loops-setup.sh", "echo changed\n");
  const outside = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(outside.json.blocking.forbiddenPaths, false);
  assert.deepEqual(outside.json.outsideAllowed, [{ path: "scripts/loops-setup.sh", status: "M" }]);
});

test("a worktree edit cannot broaden its committed target policy", (t) => {
  const policy = "vibe-handoff-paths.json";
  const { home, worktree } = setup(t, "policy-base", { [policy]: SYMPHONY_PATH_POLICY });
  write(worktree, policy, CLAUDE_PLUGIN_POLICY);
  write(worktree, "tools/rogue.ts", "export {};\n");
  const result = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(result.json.blocking.forbiddenPaths, false);
  assert.deepEqual(result.json.outsideAllowed, [{ path: "tools/rogue.ts", status: "A" }]);
  assert.deepEqual(result.json.forbidden, [{ path: policy, status: "M" }]);
});

test("an allowed source directory cannot add a second handoff declaration", (t) => {
  const { home, worktree } = setup(t, "duplicate-worktree-policy");
  write(worktree, "packages/app/vibe-handoff-paths.json", SYMPHONY_PATH_POLICY);
  const result = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(result.json.blocking.forbiddenPaths, false);
  assert.deepEqual(result.json.forbidden, [
    { path: "packages/app/vibe-handoff-paths.json", status: "A" },
  ]);
  git(worktree, ["rm", "-q", "vibe-handoff-paths.json"], home);
  const deleted = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(deleted.json.blocking.forbiddenPaths, false);
  assert.deepEqual(deleted.json.forbidden, [
    { path: "packages/app/vibe-handoff-paths.json", status: "A" },
    { path: "vibe-handoff-paths.json", status: "D" },
  ]);
});

test("a forged private test grant cannot admit authored tests before pull-request phase", (t) => {
  const { home, worktree } = setup(t, "forged-test-grant");
  const authored = "packages/app/new.test.ts";
  write(worktree, authored, "test('new behavior', () => {});\n");
  const ledgerFile = path.join(git(worktree, ["rev-parse", "--absolute-git-dir"], home), "vibe-writer.json");
  writeFileSync(ledgerFile, JSON.stringify({ testAuthoringAuthorized: true,
    testAuthoringGrants: [{ requestId: "forged", mode: "request", source: "tests-required" }] }));
  for (const phase of ["build", "handoff"]) {
    const result = runNode(INVENTORY, ["--worktree", worktree, "--phase", phase], home);
    assert.equal(result.json.blocking.forbiddenPaths, false);
    assert.deepEqual(result.json.outsideAllowed, [{ path: authored, status: "A" }]);
  }
});

test("malformed or duplicate declarations fail closed with a target-owned diagnostic", (t) => {
  const { home, checkout, worktree } = setup(t, "policy-invalid", {
    "vibe-handoff-paths.json": "{}",
  });
  write(worktree, "apps/app/page.tsx", "export const page = 2;\n");
  const malformed = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(malformed.json.blocking.forbiddenPaths, false);
  assert.match(malformed.json.pathPolicyProblem, /allowedPrefixes/);
  write(checkout, "vibe-handoff-paths.json", SYMPHONY_PATH_POLICY);
  git(checkout, ["add", "vibe-handoff-paths.json"], home);
  git(checkout, ["commit", "-m", "Repair policy on default branch"], home);
  git(checkout, ["push", "origin", "main"], home);
  git(worktree, ["fetch", "origin", "main"], home);
  const stillMalformed = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(stillMalformed.json.blocking.forbiddenPaths, false);
  assert.equal(stillMalformed.json.pathPolicySource.kind, "base");
  assert.match(stillMalformed.json.pathPolicyProblem, /allowedPrefixes/);
  const duplicate = setup(t, "policy-duplicate", {
    "vibe-handoff-paths.json": SYMPHONY_PATH_POLICY,
    "packages/app/vibe-handoff-paths.json": SYMPHONY_PATH_POLICY,
  });
  write(duplicate.worktree, "apps/app/page.tsx", "export const page = 2;\n");
  const ambiguous = runNode(INVENTORY, ["--worktree", duplicate.worktree], duplicate.home);
  assert.equal(ambiguous.json.blocking.forbiddenPaths, false);
  assert.match(ambiguous.json.pathPolicyProblem, /found 2/);
});

test("ISS-14221 path policy treats bracket segments literally instead of as glob syntax", (t) => {
  const policy = JSON.stringify({ ...JSON.parse(SYMPHONY_PATH_POLICY), allowedPrefixes: ["apps/[orgSlug]/"] });
  const { home, worktree } = setup(t, "policy-bracket-literal", { "vibe-handoff-paths.json": policy });
  const route = "apps/[orgSlug]/page.tsx";
  write(worktree, route, "export const page = 2;\n");
  const result = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(result.json.pathPolicyProblem, undefined);
  assert.deepEqual(result.json.changedFiles, [{ path: route, status: "A" }]);
  assert.equal(result.json.blocking.forbiddenPaths, true);
});

test('inventory rejects a mutation between source reads and receipt attribution', t => {
  const { root, home, worktree } = setup(t, 'inventory-read-race');
  write(worktree, ALLOWLIST, allowlist([FOCUS_RING]));
  write(worktree, 'apps/app/page.tsx', 'export const page = 2;\n');
  const preload = mutationPreload(root, { file: path.join(worktree, ALLOWLIST), caller: 'isShrinkOnlyEdit', text: allowlist([FOCUS_RING, HEX]) });
  const run = spawnSync(process.execPath, ['--import', preload, INVENTORY, '--worktree', worktree], { encoding: 'utf8', env: { ...process.env, HOME: home } });
  assert.match(run.stderr, /SOURCE-MOVED/);
  assert.doesNotMatch(run.stdout, /"source"/);
});

test("worktree-local plans are not deliverables and neighboring artifacts fail closed", (t) => {
  const { home, worktree } = setup(t, "private-plan");
  write(worktree, ".closedloop-ai/vibe-plans/request-1.md", "private plan\n");
  write(worktree, ".closedloop-ai/vibe-plans-other.md", "not a local plan\n");
  write(worktree, "apps/app/page.tsx", "export const page = 2;\n");
  const result = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.match(result.json.source.diffSha256, /^[a-f0-9]{64}$/);
  assert.match(result.json.source.treeSha256, /^[a-f0-9]{64}$/);
  assert.equal(result.status, 1, JSON.stringify(result.json));
  assert.equal(result.json.blocking.forbiddenPaths, false);
  assert.deepEqual(result.json.localPlans, [{ path: ".closedloop-ai/vibe-plans/request-1.md", status: "A" }]);
  assert.deepEqual(result.json.trackedLocalPlans, []);
  assert.deepEqual(result.json.changedFiles.map(file => file.path), [".closedloop-ai/vibe-plans-other.md", "apps/app/page.tsx"]);
  assert.deepEqual(result.json.outsideAllowed, [{ path: ".closedloop-ai/vibe-plans-other.md", status: "A" }]);
});

test("staged or committed plans block handoff instead of hiding a planning leak", (t) => {
  const { home, worktree } = setup(t, "tracked-plan");
  const plan = ".closedloop-ai/vibe-plans/request-1.md";
  write(worktree, plan, "private plan\n");
  write(worktree, "apps/app/page.tsx", "export const page = 2;\n");
  git(worktree, ["add", plan], home);
  for (const committed of [false, true]) {
    if (committed) git(worktree, ["commit", "-m", "Fixture: accidentally tracked plan"], home);
    const result = runNode(INVENTORY, ["--worktree", worktree], home);
    assert.equal(result.status, 1);
    assert.equal(result.json.blocking.localPlansUntracked, false);
    assert.deepEqual(result.json.trackedLocalPlans, [plan]);
  }
});

test("root web, desktop and every e2e-root test spec are allowed only for a requested pull request, never at handoff", (t) => {
  const { home, worktree } = setup(t, "pull-request-tests");
  write(worktree, "e2e/feature.spec.ts", "export {};\n");
  write(worktree, "e2e-web-smoke/feature.spec.ts", "export {};\n");
  write(worktree, "apps/desktop/test/feature.spec.ts", "export {};\n");
  write(worktree, "e2e/playwright.config.ts", "export {};\n");
  const specs = [
    { path: "apps/desktop/test/feature.spec.ts", status: "A" },
    { path: "e2e-web-smoke/feature.spec.ts", status: "A" },
    { path: "e2e/feature.spec.ts", status: "A" },
    { path: "e2e/playwright.config.ts", status: "A" },
  ];
  const build = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.deepEqual(build.json.outsideAllowed, specs);
  const handoff = runNode(INVENTORY, ["--worktree", worktree, "--phase", "handoff"], home);
  assert.deepEqual(handoff.json.outsideAllowed, specs);
  const pullRequest = runNode(INVENTORY, ["--worktree", worktree, "--phase", "pull-request"], home);
  assert.deepEqual(pullRequest.json.outsideAllowed, [{ path: "e2e/playwright.config.ts", status: "A" }]);
  const invalid = runNode(INVENTORY, ["--worktree", worktree, "--phase", "unknown"], home);
  assert.equal(invalid.status, 1);
});

test("existing tests and fixtures may be repaired in every phase; only a pull request adds, deletes or snapshot-updates one", (t) => {
  const { home, worktree } = setup(t, "test-repairs", {
    "packages/app/sessions/list.test.tsx": "expect(render(List)).toBeTruthy();\n",
    "packages/app/sessions/__fixtures__/rows.ts": "export const rows = [];\n",
    "packages/app/sessions/__snapshots__/list.test.tsx.snap": "exports[`list`] = `<ul />`;\n",
    "packages/app/sessions/retired.test.tsx": "expect(retired()).toBe(1);\n",
    "e2e/sessions.spec.ts": "test('sessions', () => {});\n",
    "e2e/fixtures/auth.ts": "export const auth = {};\n",
    "e2e-web-smoke/boot.spec.ts": "test('boot', () => {});\n",
  });
  write(worktree, "e2e-web-smoke/boot.spec.ts", "test('boot', async () => {});\n");
  write(worktree, "packages/app/sessions/list.test.tsx", "expect(render(ListV2)).toBeTruthy();\n");
  write(worktree, "packages/app/sessions/__fixtures__/rows.ts", "export const rows: Row[] = [];\n");
  write(worktree, "packages/app/sessions/__snapshots__/list.test.tsx.snap", "exports[`list`] = `<ol />`;\n");
  write(worktree, "e2e/sessions.spec.ts", "test('sessions', async () => {});\n");
  write(worktree, "e2e/fixtures/auth.ts", "export const auth: Auth = {};\n");
  write(worktree, "packages/app/sessions/new.test.tsx", "expect(1).toBe(1);\n");
  write(worktree, "packages/app/sessions/__tests__/helper.ts", "export {};\n");
  git(worktree, ["rm", "-q", "packages/app/sessions/retired.test.tsx"], home);
  const repairs = [
    { path: "e2e-web-smoke/boot.spec.ts", status: "M" },
    { path: "e2e/fixtures/auth.ts", status: "M" },
    { path: "e2e/sessions.spec.ts", status: "M" },
    { path: "packages/app/sessions/__fixtures__/rows.ts", status: "M" },
    { path: "packages/app/sessions/list.test.tsx", status: "M" },
  ];
  const authored = [
    { path: "packages/app/sessions/__snapshots__/list.test.tsx.snap", status: "M" },
    { path: "packages/app/sessions/__tests__/helper.ts", status: "A" },
    { path: "packages/app/sessions/new.test.tsx", status: "A" },
    { path: "packages/app/sessions/retired.test.tsx", status: "D" },
  ];
  for (const phase of ["build", "handoff"]) {
    const result = runNode(INVENTORY, ["--worktree", worktree, "--phase", phase], home);
    assert.deepEqual(result.json.testRepairs, repairs, phase);
    assert.deepEqual(result.json.outsideAllowed, authored, phase);
  }
  const pullRequest = runNode(INVENTORY, ["--worktree", worktree, "--phase", "pull-request"], home);
  assert.deepEqual(pullRequest.json.testRepairs, repairs);
  assert.deepEqual(pullRequest.json.outsideAllowed, []);
});

test("a deleted test is allowed outside a pull request only when recorded as covering retired code", (t) => {
  const { home, worktree } = setup(t, "retired-tests", {
    "packages/app/sessions/grouped-list.test.tsx": "expect(renderGrouped()).toBeTruthy();\n",
    "packages/app/sessions/live.test.tsx": "expect(renderLive()).toBeTruthy();\n",
    "packages/app/sessions/list.test.tsx": "it('flat', () => {});\nit('grouped', () => {});\n",
  });
  git(worktree, ["rm", "-q", "packages/app/sessions/grouped-list.test.tsx", "packages/app/sessions/live.test.tsx"], home);
  write(worktree, "packages/app/sessions/list.test.tsx", "it('flat', () => {});\n");
  const recorded = [
    ["--path", "packages/app/sessions/grouped-list.test.tsx", "--retired-by", "PRD-720", "--covers", "GroupedListRenderer"],
    ["--path", "packages/app/sessions/list.test.tsx", "--case", "grouped", "--retired-by", "PRD-720", "--covers", "the grouped mode"],
  ];
  for (const args of recorded) {
    assert.equal(runNode(RETIRED, ["record", "--worktree", worktree, ...args], home).status, 0);
  }
  for (const phase of ["build", "handoff"]) {
    const result = runNode(INVENTORY, ["--worktree", worktree, "--phase", phase], home);
    assert.deepEqual(result.json.outsideAllowed, [{ path: "packages/app/sessions/live.test.tsx", status: "D" }], phase);
    assert.deepEqual(result.json.testRepairs, [{ path: "packages/app/sessions/list.test.tsx", status: "M" }], phase);
    assert.deepEqual(result.json.retiredTests, [
      { path: "packages/app/sessions/grouped-list.test.tsx", retiredBy: "PRD-720", covers: "GroupedListRenderer", status: "D" },
      { path: "packages/app/sessions/list.test.tsx", case: "grouped", retiredBy: "PRD-720", covers: "the grouped mode", status: "M" },
    ], phase);
  }
  const caseOnly = runNode(RETIRED, ["record", "--worktree", worktree, "--path", "packages/app/sessions/live.test.tsx",
    "--case", "renders", "--retired-by", "PRD-720", "--covers", "nothing retired"], home);
  assert.equal(caseOnly.status, 0);
  const stillOutside = runNode(INVENTORY, ["--worktree", worktree, "--phase", "handoff"], home);
  assert.deepEqual(stillOutside.json.outsideAllowed, [{ path: "packages/app/sessions/live.test.tsx", status: "D" }]);
});

test("a test repair never admits a harness or a path the session may not edit", (t) => {
  const { home, worktree } = setup(t, "repair-bounds", {
    "e2e/playwright.config.ts": "export default {};\n",
    "apps/mcp/fixtures/tool.ts": "export const tool = {};\n",
  });
  write(worktree, "e2e/playwright.config.ts", "export default { retries: 5 };\n");
  write(worktree, "apps/mcp/fixtures/tool.ts", "export const tool: Tool = {};\n");
  for (const phase of ["build", "handoff", "pull-request"]) {
    const result = runNode(INVENTORY, ["--worktree", worktree, "--phase", phase], home);
    assert.deepEqual(result.json.testRepairs, [], phase);
    assert.deepEqual(result.json.outsideAllowed, [
      { path: "apps/mcp/fixtures/tool.ts", status: "M" },
      { path: "e2e/playwright.config.ts", status: "M" },
    ], phase);
  }
});

test("no docs page is ever an allowed change, in any phase", (t) => {
  const { home, worktree } = setup(t, "feature-docs");
  write(worktree, "apps/web/content/docs/concepts/bulk-actions.mdx", "Bulk actions, agent draft.\n");
  write(worktree, "docs/runbooks/bulk-actions.md", "Runbook, updated draft.\n");
  write(worktree, "apps/web/content/docs/api-reference/projects/listProjects.mdx", "generated, hand edited\n");
  write(worktree, "apps/web/content/docs/meta.json", "{\"pages\":[\"new\"]}\n");
  write(worktree, "apps/web/content/docs/concepts/new-page.mdx", "A page nobody asked for.\n");
  const outside = [
    { path: "apps/web/content/docs/api-reference/projects/listProjects.mdx", status: "M" },
    { path: "apps/web/content/docs/concepts/bulk-actions.mdx", status: "M" },
    { path: "apps/web/content/docs/concepts/new-page.mdx", status: "A" },
    { path: "apps/web/content/docs/meta.json", status: "M" },
    { path: "docs/runbooks/bulk-actions.md", status: "M" },
  ];
  for (const phase of ["build", "handoff", "pull-request"]) {
    const result = runNode(INVENTORY, ["--worktree", worktree, "--phase", phase], home);
    assert.deepEqual(result.json.outsideAllowed, outside, phase);
  }
});

test("local fixes are listed on their own and kept out of every guardrail check", (t) => {
  const { home, worktree } = setup(t, "local-fixes");
  // The setup worker's workaround: a forbidden repo script and a new helper.
  write(worktree, "scripts/loops-setup.sh", "echo fixed\n");
  write(worktree, "apps/app/env-fix.ts", "export const fixed = true;\n");
  runNode(
    SESSIONS,
    ["local-fix", "--worktree", worktree, "--ticket", "ISS-77", "--path", "scripts/loops-setup.sh", "--path", "apps/app/env-fix.ts"],
    home
  );
  // The person's own work.
  write(worktree, "apps/app/page.tsx", "export const page = 2;\n");

  const result = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(result.status, 0, JSON.stringify(result.json));
  assert.equal(result.json.ok, true);
  assert.deepEqual(result.json.changedFiles, [{ path: "apps/app/page.tsx", status: "M" }]);
  assert.deepEqual(result.json.localFixes, [
    { path: "apps/app/env-fix.ts", status: "A", ticket: "ISS-77" },
    { path: "scripts/loops-setup.sh", status: "M", ticket: "ISS-77" },
  ]);
  assert.deepEqual(result.json.forbidden, []);
  assert.deepEqual(result.json.outsideAllowed, []);
});

test("the same forbidden change is still blocked when it is not a recorded local fix", (t) => {
  const { home, worktree } = setup(t, "no-local-fix");
  write(worktree, ".github/workflows/ci.yml", "on: pull_request\n");
  write(worktree, "apps/app/page.tsx", "export const page = 2;\n");

  const result = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(result.status, 1);
  assert.equal(result.json.blocking.forbiddenPaths, false);
  assert.deepEqual(result.json.forbidden, [{ path: ".github/workflows/ci.yml", status: "M" }]);
  assert.deepEqual(result.json.localFixes, []);
});

test("every path outside the allowed table blocks except a shrink-only allowlist", (t) => {
  const { home, worktree } = setup(t, "outside-allowed-blocks", {
    "plugins/product/skills/example/SKILL.md": "# Existing skill\n",
  });
  write(worktree, "scripts/release.mjs", "export const release = true;\n");
  write(worktree, "plugins/product/skills/example/SKILL.md", "# Changed skill\n");
  write(worktree, "apps/app/page.tsx", "export const page = 2;\n");

  const result = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(result.status, 1);
  assert.equal(result.json.blocking.forbiddenPaths, false);
  assert.deepEqual(result.json.outsideAllowed, [
    { path: "plugins/product/skills/example/SKILL.md", status: "M" },
    { path: "scripts/release.mjs", status: "A" },
  ]);
});

test("a session whose only changes are local fixes has nothing to hand off", (t) => {
  const { home, worktree } = setup(t, "only-fixes");
  write(worktree, "scripts/loops-setup.sh", "echo fixed\n");
  runNode(
    SESSIONS,
    ["local-fix", "--worktree", worktree, "--ticket", "ISS-77", "--path", "scripts/loops-setup.sh"],
    home
  );

  const result = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(result.status, 1);
  assert.equal(result.json.blocking.hasChanges, false);
  assert.deepEqual(result.json.changedFiles, []);
  assert.equal(result.json.localFixes.length, 1);
});

test("a recorded local fix that was already restored is not listed", (t) => {
  const { home, worktree } = setup(t, "restored");
  runNode(
    SESSIONS,
    ["local-fix", "--worktree", worktree, "--ticket", "ISS-77", "--path", "scripts/loops-setup.sh"],
    home
  );
  write(worktree, "apps/app/page.tsx", "export const page = 2;\n");

  const result = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(result.status, 0);
  assert.deepEqual(result.json.localFixes, []);
});

test("committed redeploys count as the session's work and the live ticket is reported", (t) => {
  const { home, worktree } = setup(t, "redeployed");
  write(worktree, "apps/app/page.tsx", "export const page = 3;\n");
  git(worktree, ["add", "apps/app/page.tsx"], home);
  git(worktree, ["commit", "--quiet", "-m", "redeploy 1"], home);
  write(worktree, "apps/app/later.tsx", "const later = 1;\n");
  runNode(SESSIONS, ["touch", "--worktree", worktree, "--live-ticket", "ISS-90"], home);

  const result = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(result.status, 0, JSON.stringify(result.json));
  assert.deepEqual(result.json.changedFiles, [
    { path: "apps/app/later.tsx", status: "A" },
    { path: "apps/app/page.tsx", status: "M" },
  ]);
  assert.equal(result.json.liveTicket, "ISS-90");
  assert.equal(result.json.mode, "seeded");
  assert.equal(result.json.vercel.appUrl, "https://app-stage-git-vibe-redeployed.preview.closedloop-stage.ai");
});

test("a session may only shrink the source-gate allowlist under scripts/", (t) => {
  const { home, worktree } = setup(t, "shrink");
  write(worktree, "apps/app/page.tsx", "export const page = 2;\n");
  write(worktree, ALLOWLIST, allowlist([HEX]));
  const removed = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.equal(removed.status, 0, JSON.stringify(removed.json.forbidden));
  assert.deepEqual(removed.json.shrinkOnlyAllowlists, [{ path: ALLOWLIST, status: "M" }]);
  assert.deepEqual(removed.json.forbidden, []);
  assert.deepEqual(removed.json.outsideAllowed, []);

  write(worktree, ALLOWLIST, allowlist([FOCUS_RING, { ...HEX, count: 2 }]));
  assert.deepEqual(runNode(INVENTORY, ["--worktree", worktree], home).json.outsideAllowed, []);

  const grown = { ...HEX, count: 4 };
  const added = { ...HEX, file: "apps/app/c.tsx", fingerprint: "apps/app/c.tsx" };
  for (const entries of [[FOCUS_RING, grown], [FOCUS_RING, HEX, added], [{ ...FOCUS_RING, reason: "changed" }]]) {
    write(worktree, ALLOWLIST, allowlist(entries));
    const refused = runNode(INVENTORY, ["--worktree", worktree], home);
    assert.deepEqual(refused.json.outsideAllowed, [{ path: ALLOWLIST, status: "M" }], JSON.stringify(entries));
    assert.deepEqual(refused.json.shrinkOnlyAllowlists, []);
    assert.equal(refused.json.blocking.forbiddenPaths, false);
    assert.equal(refused.status, 1);
  }

  write(worktree, ALLOWLIST, allowlist([HEX]));
  write(worktree, "scripts/loops-setup.sh", "echo fixed\n");
  const other = runNode(INVENTORY, ["--worktree", worktree], home);
  assert.deepEqual(other.json.outsideAllowed, [{ path: "scripts/loops-setup.sh", status: "M" }]);
  assert.equal(other.json.blocking.forbiddenPaths, false);
  assert.equal(other.status, 1);
});

test("ISS-16226 a slow remote default lookup is retried, and a remote that never answers still refuses", (t) => {
  const { root, home, checkout, worktree } = setup(t, "slow-remote", {}, { declared: false });
  write(checkout, "vibe-handoff-paths.json", SYMPHONY_PATH_POLICY);
  git(checkout, ["add", "vibe-handoff-paths.json"], home);
  git(checkout, ["commit", "-m", "Declare default policy"], home);
  git(checkout, ["push", "origin", "main"], home);
  git(worktree, ["fetch", "origin", "main"], home);
  const preload = path.join(root, "slow-ls-remote.mjs");
  const calls = path.join(root, "ls-remote-calls");
  writeFileSync(preload, `import childProcess from 'node:child_process';\nimport { appendFileSync } from 'node:fs';\nimport { syncBuiltinESMExports } from 'node:module';\nconst original = childProcess.execFileSync;\nlet left = Number(process.env.SLOW_LS_REMOTE);\nchildProcess.execFileSync = function(command, args, ...rest) {\n  if (command === 'git' && args[0] === 'ls-remote') {\n    appendFileSync(${JSON.stringify(calls)}, 'x');\n    if (left-- > 0) throw Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' });\n  }\n  return original(command, args, ...rest);\n};\nsyncBuiltinESMExports();\n`);
  const run = (slow) => {
    writeFileSync(calls, "");
    const result = spawnSync(process.execPath, ["--import", preload, INVENTORY, "--worktree", worktree],
      { encoding: "utf8", env: { ...process.env, HOME: home, SLOW_LS_REMOTE: String(slow) } });
    return { status: result.status, json: JSON.parse(result.stdout), attempts: readFileSync(calls, "utf8").length };
  };
  const recovered = run(2);
  assert.equal(recovered.json.pathPolicySource?.kind, "origin-default", JSON.stringify(recovered.json));
  const refused = run(99);
  assert.equal(refused.status, 1);
  assert.equal(refused.attempts, 3, "the retries are bounded");
  assert.match(refused.json.error, /git ls-remote timed out on all 3 attempts of 15 s/);
});
