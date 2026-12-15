import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { bindProviderInProcess, makeHome } from "./test-fixtures.mjs";
import { backlogProjectQuestion, namedTicketProject, rememberBacklogProject, resolveBacklogProject, savedBacklogProject, ticketWorkStart } from "./ticket-project.mjs";
import { readVibeUserConfig, updateVibeUserConfig } from "../../../lib/vibe/scripts/vibe-user-config.mjs";

bindProviderInProcess(test.after);

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "ticket-project.mjs");

const ACTOR = { id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", organizationId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb" };
const PERSON = { ...ACTOR, id: "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee" };
const PROJECT = { id: "cccccccc-cccc-cccc-cccc-cccccccccccc", organizationId: ACTOR.organizationId, slug: "PRO-7", name: "Product Backlog" };
const DUPLICATE = { ...PROJECT, id: "dddddddd-dddd-dddd-dddd-dddddddddddd", slug: "PRO-8" };
const WEEK = { ...PROJECT, id: "99999999-9999-9999-9999-999999999999", slug: "PRO-9", name: "11/16-11/20" };
const NOW = Date.parse("2026-11-19T21:25:00Z");
const expected = { id: PROJECT.id, name: PROJECT.name, slug: PROJECT.slug };
// The live tracker reply shapes (read-only get-me, list-projects and get-document calls, 2026-11-24): only the current-user
// record carries organizationId; a project page and a ticket do not, and a project's slug may be null.
const liveTicket = (slug, status) => ({ id: "01a1f1d2-9e26-745f-8907-28c7dbab95e6", title: "Fixture ticket", slug, type: "FEATURE", status,
  projectId: PROJECT.id, priority: null, assigneeId: ACTOR.id, latestVersion: 1, updatedAt: "2026-11-19T16:48:05.017Z" });

test("AC-76 ISS-14476 resolves full project URL, exact name, UUID and slug using tracked projects only", () => {
  for (const input of [`https://app.closedloop.ai/projects/${PROJECT.id}`, PROJECT.name, PROJECT.id, PROJECT.slug]) {
    assert.deepEqual(resolveBacklogProject(input, [PROJECT], ACTOR), { status: "confirmed", project: expected });
  }
  assert.deepEqual(resolveBacklogProject(PROJECT.name, [PROJECT, DUPLICATE], ACTOR), { status: "ambiguous", count: 2 });
  assert.equal(resolveBacklogProject("no project", [PROJECT], ACTOR).status, "not-found");
  assert.equal(resolveBacklogProject(PROJECT.name, [PROJECT], ACTOR, { complete: false }).status, "incomplete");
  assert.equal(resolveBacklogProject("https://not-closedloop.example/projects/PRO-7", [PROJECT], ACTOR).status, "not-found");
  assert.equal(resolveBacklogProject(WEEK.id, [WEEK], ACTOR).status, "weekly");
  assert.equal(resolveBacklogProject(PROJECT.id, [{ ...PROJECT, organizationId: PERSON.id }], ACTOR).status, "not-found");
});

test("AC-76 ISS-14476 asks once, asks anew only after unresolved answers, and saves by person without replacing repo config", async (t) => {
  const { home, cleanup } = makeHome("vibe-backlog-choice-");
  t.after(cleanup);
  await updateVibeUserConfig(home, (current) => ({ config: { ...current, repo: "/existing" } }));
  const ask = (options = {}) => backlogProjectQuestion(ACTOR, { home, ...options });
  const first = await ask();
  assert.equal(first.ask, true);
  assert.equal((await ask()).ask, false);
  assert.equal((await ask({ answer: PROJECT.name, projects: [PROJECT], complete: false })).status, "incomplete");
  const ambiguous = await ask({ answer: PROJECT.name, projects: [PROJECT, DUPLICATE], complete: true });
  assert.equal(ambiguous.status, "ambiguous");
  assert.equal(ambiguous.ask, true);
  assert.notEqual(ambiguous.key, first.key);
  assert.equal((await ask()).ask, false);
  const missing = await ask({ answer: "no candidate", projects: [PROJECT], complete: true });
  assert.equal(missing.status, "not-found");
  assert.equal(missing.ask, true);
  const accepted = await ask({ answer: PROJECT.id, projects: [PROJECT] });
  assert.deepEqual(accepted.project, expected);
  assert.deepEqual(await ask(), { status: "saved", project: expected, ask: true,
    question: `Would you like to create the ticket in your default backlog project ${PROJECT.name} or somewhere else?` });
  assert.equal(savedBacklogProject(PERSON, home), null);
  await rememberBacklogProject(PERSON, { ...DUPLICATE, slug: null }, home);
  assert.equal(savedBacklogProject(PERSON, home).slug, null);
  assert.deepEqual(savedBacklogProject(ACTOR, home), expected);
  assert.equal(readVibeUserConfig(home).repo, "/existing");
});

test("project selection and work start accept tracker rows without an organization ID", () => {
  const ticket = liveTicket("ISS-7", "BACKLOG");
  assert.deepEqual(resolveBacklogProject(PROJECT.name, [PROJECT, WEEK], ACTOR), { status: "confirmed", project: expected });
  assert.deepEqual(ticketWorkStart(ACTOR, ticket, [PROJECT, WEEK], NOW), {
    documentId: "ISS-7", projectId: WEEK.id, status: "IN_PROGRESS", expectedStatus: "BACKLOG",
  });
  assert.throws(() => ticketWorkStart(ACTOR, { ...ticket, organizationId: PERSON.id }, [WEEK], NOW), /unstarted ticket/);
  assert.throws(() => ticketWorkStart(ACTOR, { ...ticket, status: "IN_PROGRESS" }, [WEEK], NOW), /unstarted ticket/);
  assert.throws(() => ticketWorkStart(ACTOR, ticket, [WEEK, { ...WEEK, id: DUPLICATE.id }], NOW), /exactly one/);
  assert.equal(resolveBacklogProject(PROJECT.id, [{ ...PROJECT, organizationId: PERSON.id }], ACTOR).status, "not-found");
});

test("ISS-15021 AC-1 AC-6 the saved backlog project is offered by name as a default, and a new answer replaces it", async (t) => {
  const { home, cleanup } = makeHome("vibe-backlog-default-");
  t.after(cleanup);
  await rememberBacklogProject(ACTOR, PROJECT, home);
  const offered = await backlogProjectQuestion(ACTOR, { home });
  assert.equal(offered.status, "saved");
  assert.equal(offered.ask, true, "the default is offered as a question every time a ticket is created");
  assert.deepEqual(offered.project, expected);
  assert.equal(offered.question, `Would you like to create the ticket in your default backlog project ${PROJECT.name} or somewhere else?`);
  const other = { ...DUPLICATE, name: "Platform Backlog" };
  const replaced = await backlogProjectQuestion(ACTOR, { home, answer: other.slug, projects: [PROJECT, other], complete: true });
  assert.equal(replaced.status, "confirmed");
  assert.deepEqual(savedBacklogProject(ACTOR, home), { id: other.id, name: other.name, slug: other.slug });
  const unresolved = await backlogProjectQuestion(ACTOR, { home, answer: "no such project", projects: [PROJECT, other], complete: true });
  assert.equal(unresolved.status, "not-found");
  assert.equal(unresolved.ask, true);
  assert.equal(savedBacklogProject(ACTOR, home).id, other.id, "an answer that names no project keeps the saved default");
});

test("ISS-15021 AC-2 a project the person names resolves for one ticket, weekly projects included, without changing the default", async (t) => {
  const { home, cleanup } = makeHome("vibe-named-project-");
  t.after(cleanup);
  await rememberBacklogProject(ACTOR, PROJECT, home);
  assert.deepEqual(namedTicketProject(WEEK.name, [PROJECT, WEEK], ACTOR),
    { status: "confirmed", project: { id: WEEK.id, name: WEEK.name, slug: WEEK.slug } });
  assert.equal(namedTicketProject(WEEK.name, [PROJECT, WEEK], ACTOR, { complete: false }).status, "incomplete");
  assert.equal(namedTicketProject(PROJECT.name, [PROJECT, DUPLICATE], ACTOR).status, "ambiguous");
  assert.deepEqual(savedBacklogProject(ACTOR, home), expected);
});

test("ISS-15021 AC-2 the place command resolves the project the person named from this conversation's tracker reads", (t) => {
  const { home, cleanup } = makeHome("vibe-place-cli-");
  t.after(cleanup);
  const evidence = path.join(home, "project-reads.json");
  writeFileSync(evidence, JSON.stringify({ actor: ACTOR, projects: [PROJECT, WEEK], complete: true }));
  const place = (...args) => spawnSync(process.execPath, [SCRIPT, "place", "--evidence", evidence, ...args],
    { env: { ...process.env, HOME: home }, encoding: "utf8", timeout: 10_000 });
  const named = place("--answer", WEEK.name);
  assert.equal(named.status, 0, named.stderr);
  assert.deepEqual(JSON.parse(named.stdout), { status: "confirmed", project: { id: WEEK.id, name: WEEK.name, slug: WEEK.slug } });
  const missing = place();
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /place needs --answer/);
  assert.equal(savedBacklogProject(ACTOR, home), null, "placing one ticket saves no default");
});

