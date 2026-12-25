// @vibe-test-reads plugins/vibe/
// @vibe-test-reads plugins/vibe-closedloop-provider/
// @vibe-test-reads plugins/vibe-core/
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildClosedLoopVibe, DEFAULT_PATHS, REPO } from "./build.js";

interface ToolNote { name: string; text: string; repositories: string }
const readNotes = (root: string): ToolNote[] =>
  JSON.parse(readFileSync(join(root, "provider.json"), "utf8")).data.guards.toolNotes;
const [note] = readNotes(DEFAULT_PATHS.provider) as [ToolNote];

const words = (text: string): string => text.toLowerCase().replace(/[^a-z']+/g, " ").trim();

/** Files under `root` that hold eight words in a row of the note's text, or its repository condition. */
function leaks(root: string): string[] {
  const list = words(note.text).split(" ");
  const phrases = list.slice(7).map((_, index) => list.slice(index, index + 8).join(" "));
  const conditions = [note.repositories, JSON.stringify(note.repositories).slice(1, -1), note.repositories.replaceAll("/", "\\/")];
  return readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).flatMap((entry) => {
    const file = join(entry.parentPath, entry.name);
    const text = readFileSync(file, "utf8");
    const plain = words(text);
    return conditions.some((condition) => text.includes(condition)) || phrases.some((phrase) => plain.includes(phrase)) ? [file] : [];
  });
}

describe("the pull request comment note", () => {
  let scratch = "";
  let built = "";
  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), "vibe-tool-note-"));
    built = join(scratch, "vibe");
    buildClosedLoopVibe({ ...DEFAULT_PATHS, output: built });
  });
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  let homes = 0;
  const newHome = (): string => {
    const home = join(scratch, `home-${++homes}`);
    mkdirSync(home);
    return home;
  };
  /** The PostToolUse hook's own output for one event, as the harness reads it. */
  const shown = (root: string, home: string, event: Record<string, unknown>): string | null => {
    const run = spawnSync(process.execPath, [join(root, "hooks/post-tool-use.mjs")], { encoding: "utf8",
      input: JSON.stringify({ hook_event_name: "PostToolUse", session_id: "session-1", ...event }), env: { PATH: process.env.PATH, HOME: home } });
    expect([run.status, run.stderr]).toEqual([0, ""]);
    return run.stdout ? JSON.parse(run.stdout).hookSpecificOutput.additionalContext : null;
  };
  const bash = (command: string, stdout = "a comment") => ({ tool_name: "Bash", tool_input: { command }, tool_response: { stdout } });

  it("stays out of the generic vibe and vibe-core sources", () => {
    for (const plugin of ["vibe", "vibe-core"]) expect(leaks(join(REPO, "plugins", plugin))).toEqual([]);
    const planted = join(scratch, "planted");
    mkdirSync(planted);
    writeFileSync(join(planted, "text.md"), note.text.replaceAll(" ", "\n"));
    writeFileSync(join(planted, "condition.mjs"), `const only = /${note.repositories.replaceAll("/", "\\/")}/;`);
    expect(leaks(planted)).toHaveLength(2);
  });

  it("says who wrote the comments, what they lack and how to use them", () => {
    for (const part of [/written by review bots, even when they appear under a teammate's name/, /ranks human comments higher does not apply/,
      /do not have the ticket, the PRD or the rulings/, /Check each comment against the code and the requirements/,
      /Do not apply a suggestion as written, and do not change required behavior/, /If the operator says a comment is theirs, follow it/]) {
      expect(note.text).toMatch(part);
    }
  });

  it("shows once per pull request and session, in Claude and in Codex, with no active vibe session", () => {
    const read = bash("gh pr view 5 --repo closedloop-ai/claude-plugins --comments");
    for (const event of [read, { ...read, turn_id: "turn-1", model: "a-model", tool_response: "a comment" }]) {
      const home = newHome();
      expect(shown(built, home, event)).toBe(note.text);
      expect(shown(built, home, event)).toBeNull();
      expect(shown(built, home, { ...event, session_id: "session-2" })).toBe(note.text);
    }
  });

  it("shows nothing outside the organization, for an unknown repository, or in the generic vibe", () => {
    const home = newHome();
    expect(shown(built, home, bash("gh pr view 5 --repo someone/claude-plugins --comments"))).toBeNull();
    expect(shown(built, home, { ...bash("gh pr view 5 --comments"), cwd: REPO })).toBeNull();
    expect(shown(DEFAULT_PATHS.source, home, bash("gh pr view 5 --repo closedloop-ai/claude-plugins --comments"))).toBeNull();
  });

  it("covers the calls that return comments, reviews or threads, and no write", async () => {
    const { providerToolNote } = await import(join(built, "hooks/provider-tool-note.mjs"));
    const context = (event: Record<string, unknown>): string | null =>
      providerToolNote({ session_id: "session-1", ...event }, { home: newHome() })?.context ?? null;
    const api = "repos/closedloop-ai/app/pulls/5";
    const query = "query($owner: String!, $repo: String!, $pr: Int!) { repository(owner: $owner, name: $repo) { pullRequest(number: $pr) { reviewThreads(first: 50) { nodes { id } } } } }";
    const variables = "-f owner=closedloop-ai -f repo=app -F pr=5";
    const mcp = (tool: string, input: Record<string, unknown>, text = "a comment") => ({ tool_name: tool,
      tool_input: { owner: "closedloop-ai", repo: "app", ...input }, tool_response: [{ type: "text", text }] });
    for (const event of [
      bash("gh pr view 5 -R closedloop-ai/app --json title,reviews --jq .reviews"),
      bash("gh -R closedloop-ai/app pr view 5 -c"),
      bash("gh pr view 5 --json comments", JSON.stringify({ comments: [{ url: "https://github.com/closedloop-ai/app/pull/5#issuecomment-1" }] })),
      bash(`gh api --paginate ${api}/comments --jq '.[].body' | head -50`), bash(`gh api ${api}/reviews`), bash(`gh api /${api}/reviews/77/comments`),
      bash("gh api repos/closedloop-ai/app/issues/5/comments", '[{"html_url":"https://github.com/closedloop-ai/app/pull/5#issuecomment-1","body":"see https://github.com/closedloop-ai/app/issues/9#issuecomment-2"}]'),
      bash(`gh api -X GET ${api}/comments -f per_page=100`),
      bash(`gh api graphql -f query='${query}' ${variables}`),
      bash(`gh api graphql -f query='{ repository(owner: "closedloop-ai", name: "app") { pullRequest(number: 5) { comments(first: 9) { nodes { body } } } } }'`),
      bash(`gh api graphql -F query=@threads.graphql ${variables}`, JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } })),
      mcp("mcp__github__get_pull_request_comments", { pull_number: 5 }), mcp("mcp__github__get_pull_request_reviews", { pull_number: 5 }),
      mcp("mcp__plugin_github_github__pull_request_read", { method: "get_review_comments", pullNumber: 5 }),
      mcp("mcp__github__issue_read", { method: "get_comments", issue_number: 5 }, '[{"html_url":"https://github.com/closedloop-ai/app/pull/5#issuecomment-1"}]'),
    ]) expect(context(event), JSON.stringify(event)).toBe(note.text);
    for (const event of [
      bash("gh pr view 5 -R closedloop-ai/app"), bash("gh pr view 5 -R closedloop-ai/app --json title,reviewDecision"),
      bash("gh pr comment 5 -R closedloop-ai/app --body 'comments and reviews'"), bash("gh pr review 5 -R closedloop-ai/app --comment -b done"),
      bash(`gh api ${api}/comments/9/replies -f body=done`), bash(`gh api --method POST ${api}/reviews --input review.json`), bash(`gh api ${api}/files`),
      bash("gh api graphql -f query='mutation { resolveReviewThread(input: {threadId: \"x\"}) { thread { id } } }'"),
      bash("gh api repos/closedloop-ai/app/issues/5/comments", '[{"html_url":"https://github.com/closedloop-ai/app/issues/5#issuecomment-1"}]'),
      bash("gh api repos/closedloop-ai/app/issues/5/comments --jq '.[].body'"),
      mcp("mcp__github__add_issue_comment", { issue_number: 5 }), mcp("mcp__github__pull_request_read", { method: "get_files", pullNumber: 5 }),
    ]) expect(context(event), JSON.stringify(event)).toBeNull();
  });
});
