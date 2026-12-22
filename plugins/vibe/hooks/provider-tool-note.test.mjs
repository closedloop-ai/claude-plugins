import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { makeHome } from "../skills/vibe/scripts/test-fixtures.mjs";
import { providerToolNote } from "./provider-tool-note.mjs";

const NOTE = "Read the sample guide before using these results.";
const provider = { contract: { data: { guards: { toolNotes: [{ name: "sample", text: NOTE, repositories: "^sample/", calls: [
  { command: ["gh", "pr", "view"], arguments: "(?:^|\\n)--comments(?:\\n|$)" },
  { command: ["gh", "api"], arguments: "/comments", unlessArguments: "POST" },
  { tool: "^mcp__github__get_comments$" },
] }] } } } };

const bash = (command, response = "a comment") => ({ session_id: "session-1", tool_name: "Bash", tool_input: { command }, tool_response: { stdout: response } });

function notes(t, providers = () => [provider]) {
  const { home, cleanup } = makeHome("provider-tool-note-");
  t.after(cleanup);
  return event => providerToolNote(event, { home, providers })?.context ?? null;
}

test("a provider's note is shown once per pull request and session", t => {
  const note = notes(t);
  const read = bash("gh pr view 7 --repo sample/app --comments");
  assert.equal(note(read), NOTE);
  assert.equal(note(read), null);
  assert.equal(note(bash("gh api repos/Sample/App/pulls/7/comments")), null, "another read of the same pull request");
  assert.equal(note(bash("gh api repos/sample/app/pulls/8/comments")), NOTE);
  assert.equal(note({ ...read, session_id: "session-2" }), NOTE);
  assert.equal(note({ ...read, session_id: undefined }), null, "without a session it could not be once");
});

test("the repository comes from the call or its returned links, never the working directory", t => {
  const note = notes(t);
  const link = (repository, number = 9) => JSON.stringify([{ html_url: `https://github.com/${repository}/pull/${number}#discussion_r1`, body: "see https://github.com/sample/app/pull/1" }]);
  assert.equal(note({ ...bash("gh pr view 7 --comments"), cwd: "/work/sample/app" }), null, "unknown");
  assert.equal(note(bash("gh pr view 7 --comments", "see https://github.com/sample/app/pull/7")), null, "a link inside a comment proves nothing");
  assert.equal(note(bash("gh pr view 7 --comments --repo other/app", link("sample/app"))), null, "the call decides first");
  assert.equal(note(bash("gh api 'repos/{owner}/{repo}/pulls/9/comments'", link("other/app"))), null);
  assert.equal(note(bash("gh api 'repos/{owner}/{repo}/pulls/9/comments'", `[${link("sample/app").slice(1, -1)},${link("other/app").slice(1)}`)), null, "two repositories");
  assert.equal(note(bash("gh api 'repos/{owner}/{repo}/pulls/9/comments' --jq '.[].body'", `first\n{"html_url": "https://github.com/sample/app/pull/1"}`)), null, "a comment's own words");
  assert.equal(note(bash("gh api 'repos/{owner}/{repo}/pulls/9/comments'", link("sample/app"))), NOTE);
  assert.equal(note(bash("gh api 'repos/{owner}/{repo}/pulls/14/comments' --jq '.[]'", link("sample/app", 14).slice(1, -1) + "\n" + link("sample/app", 14).slice(1, -1))), NOTE, "one document per line");
  assert.equal(note(bash("GH_REPO=sample/app gh pr view 10 --comments")), NOTE);
  assert.equal(note(bash("cd /work && gh pr view https://github.com/sample/app/pull/11 --comments | head")), NOTE);
  assert.equal(note({ session_id: "session-1", tool_name: "mcp__github__get_comments", tool_input: { owner: "sample", repo: "app", pullNumber: 12 },
    tool_response: [{ type: "text", text: "a comment" }] }), NOTE);
});

test("pull requests the call does not number do not hide each other", t => {
  const note = notes(t);
  for (const [first, second] of [["PR=5; gh api repos/sample/app/pulls/$PR/comments", "PR=6; gh api repos/sample/app/pulls/$PR/comments"],
    ["gh pr view feat-a -R sample/app --comments", "timeout 30 gh pr view feat-b -R sample/app --comments"]]) {
    assert.equal(note(bash(first)), NOTE);
    assert.equal(note(bash(first)), null);
    assert.equal(note(bash(second)), NOTE);
  }
});

test("a call that returns nothing, excluded or unrelated gets no note", t => {
  const note = notes(t);
  assert.equal(note(bash("gh pr view 7 --repo sample/app --comments", "")), null);
  assert.equal(note(bash("gh api repos/sample/app/pulls/7/comments", "[]")), null);
  assert.equal(note(bash("gh api -X POST repos/sample/app/pulls/7/comments -f body=hi")), null);
  assert.equal(note(bash("echo gh pr view 7 --repo sample/app --comments")), null);
});

test("a call that cannot match is dropped before the provider is read", t => {
  const note = notes(t, () => assert.fail("the provider was read"));
  for (const event of [bash("ls -la"), bash("node --test high.test.mjs"), { tool_name: "Read", tool_input: { file_path: "/gh" } },
    { tool_name: "mcp__tracker__get-document", tool_input: {} }, {}, null]) assert.equal(note(event), null);
});

test("a vibe with no provider built in shows nothing for any repository", t => {
  const { home, cleanup } = makeHome("provider-tool-note-none-");
  t.after(cleanup);
  for (const repository of ["sample/app", "other/app"]) {
    const event = bash(`gh pr view 7 --repo ${repository} --comments`);
    assert.equal(providerToolNote(event, { home }), null);
    const run = spawnSync(process.execPath, [new URL("./post-tool-use.mjs", import.meta.url).pathname],
      { input: JSON.stringify(event), encoding: "utf8", env: { PATH: process.env.PATH, HOME: home } });
    assert.deepEqual([run.status, run.stdout, run.stderr], [0, "", ""]);
  }
  assert.equal(existsSync(path.join(home, ".vibe-hook-scope")), false);
});
