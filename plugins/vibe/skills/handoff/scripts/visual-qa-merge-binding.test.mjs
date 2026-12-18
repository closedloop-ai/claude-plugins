import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { evidenceFingerprint } from "../../../lib/handoff/scripts/handoff-evidence.mjs";
import { sessionBinding } from "../../../lib/vibe/scripts/provider.mjs";
import { visualQaSessionSection } from "../../../lib/vibe/scripts/required-visual-qa.mjs";
import { mergeProblem } from "../../../hooks/merge-guard.mjs";
import { bindProviderInProcess } from "../../vibe/scripts/test-fixtures.mjs";
import { capturedFindings } from "../../vibe/scripts/fixtures/visual-qa-capture.mjs";

bindProviderInProcess(after);

const HEAD = "a".repeat(40);

/** A merge from outside the checkout of one remote writer, with the session's binding and the writer's recorded provider. */
function remoteMerge(t) {
  const root = mkdtempSync(path.join(tmpdir(), "merge-binding-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const program = path.join(root, "programs", "example");
  mkdirSync(program, { recursive: true });
  writeFileSync(path.join(program, "board.json"), JSON.stringify({ writers: {
    remote: { repo: "org/example", branch: "vibe/board", where: "remote", worktree: "/remote/board" },
  } }));
  const bound = sessionBinding(null);
  /** A bound provider whose only UI path is `ui`. */
  const declaring = (ui) => {
    const at = path.join(root, ui.replaceAll("/", "-"));
    cpSync(bound.root, at, { recursive: true });
    const contract = JSON.parse(readFileSync(path.join(bound.root, "provider.json"), "utf8"));
    contract.data.recipes.areas.ui = [ui];
    writeFileSync(path.join(at, "provider.json"), JSON.stringify(contract));
    return { ...bound, root: at };
  };
  const merge = ({ session, record, files, findings = null, body = "", listed = files.length }) => {
    const gh = (args) => {
      if (args[0] === "api") return "operator";
      return JSON.stringify(args.includes("files,changedFiles,headRefOid,body")
        ? { files: files.map((file) => ({ path: file })), changedFiles: listed, headRefOid: HEAD, body }
        : { author: { login: "operator" }, headRefName: "vibe/board" });
    };
    const readRemote = (from, args) => {
      if (args[0] === "jq") return JSON.stringify(record ?? null);
      if (args[0] === "node") return JSON.stringify(findings ? evidenceFingerprint(findings) : null);
      if (args.includes("--show-current")) return "vibe/board";
      if (args.includes("--absolute-git-dir")) return "/remote/.git";
      return args.includes("config") ? "remote.origin.url https://github.com/org/example" : HEAD;
    };
    const named = findings ? `VISUAL_QA_FINDINGS=${findings} ` : "";
    return mergeProblem(`${named}gh pr merge 7 --repo org/example --auto`, gh,
      { cwd: root, environment: { FLEET_HOME: root }, binding: session, readRemote }) ?? "";
  };
  /** The same merge with the PR head in a local checkout whose record names `record`. */
  const checkout = path.join(root, "checkout");
  const localMerge = ({ session, record, files }) => {
    if (!existsSync(checkout)) execFileSync("git", ["init", "-q", "-b", "vibe/board", checkout]);
    rmSync(program, { recursive: true, force: true });
    execFileSync("git", ["-C", checkout, "config", "remote.origin.url", "https://github.com/org/example"]);
    writeFileSync(path.join(checkout, ".git", "vibe-session.json"), JSON.stringify({ schemaVersion: 1, worktree: realpathSync(checkout), status: "active", provider: record }));
    const gh = (args) => (args[0] === "api" ? "operator" : JSON.stringify({ author: { login: "operator" }, headRefName: "vibe/board",
      files: files.map((file) => ({ path: file })), changedFiles: files.length, headRefOid: HEAD, body: "" }));
    return mergeProblem("gh pr merge 7 --repo org/example --auto", gh, { cwd: checkout, environment: {}, binding: session }) ?? "";
  };
  return { root, bound, declaring, merge, localMerge };
}

test("ISS-14883 AC-7 comparison: every record kind against every session binding and each side's files, refused as either side requires", (t) => {
  const { bound, declaring, merge } = remoteMerge(t);
  const [web, desk] = [declaring("apps/web/"), declaring("apps/desk/")];
  const unprobed = { state: "unprobed", name: "vibe-closedloop-provider", capabilities: [] };
  const uninstalled = { ...bound, name: "gone-provider", root: "/gone/provider" };
  const none = { state: "none" };
  const unknown = { missing: undefined, null: null, string: "bound", number: 1, list: [], "no state": { name: bound.name }, "unknown state": { state: "maybe" },
    disconnected: { ...bound, state: "bound-disconnected", capabilities: [] }, "no name": { ...web, name: undefined },
    "no capabilities": { ...web, capabilities: undefined }, "odd capabilities": { ...web, capabilities: "recipes" } };
  const records = { ...unknown, none, web, desk, unprobed, uninstalled };
  const sessions = { null: null, none, web, desk, unprobed, uninstalled };
  const files = { web: "apps/web/a.tsx", desk: "apps/desk/a.tsx", server: "server/a.ts" };
  const seen = new Set();
  for (const [recordKind, record] of Object.entries(records)) for (const [sessionKind, session] of Object.entries(sessions)) for (const [fileKind, file] of Object.entries(files)) {
    const why = `record ${recordKind}, session ${sessionKind}, ${file}`;
    const broken = ["unprobed", "uninstalled"].filter((kind) => [recordKind, sessionKind].includes(kind));
    const declares = ["web", "desk"].includes(sessionKind);
    let expected = "allowed";
    if (broken.length) expected = "broken";
    else if (recordKind in unknown && !declares) expected = "unknown";
    else if ([recordKind, sessionKind].includes(fileKind)) expected = "required";
    const refusal = merge({ session, record, files: [file] });
    const pattern = { allowed: /^$/, broken: /refused: visual QA cannot be checked because a provider cannot be read \((?:the plugin version check ran without connection states|the provider gone-provider this session is bound to is no longer installed)/,
      unknown: /refused: the remote writer's session record names no provider/, required: /refused: visual QA is required \(1 changed file/ }[expected];
    assert.match(refusal, pattern, why);
    seen.add(expected);
  }
  assert.deepEqual([...seen].sort(), ["allowed", "broken", "required", "unknown"]);
});

test("ISS-14883 AC-7 comparison: a local checkout's record against every session binding and each side's files, required as either side requires", (t) => {
  const { bound, declaring, localMerge } = remoteMerge(t);
  const [web, desk] = [declaring("apps/web/"), declaring("apps/desk/")];
  const unprobed = { state: "unprobed", name: "vibe-closedloop-provider", capabilities: [] };
  const uninstalled = { ...bound, name: "gone-provider", root: "/gone/provider" };
  const none = { state: "none" };
  const records = { missing: undefined, null: null, none, disconnected: { ...bound, state: "bound-disconnected", capabilities: [] }, web, desk, unprobed, uninstalled };
  const files = { web: "apps/web/a.tsx", desk: "apps/desk/a.tsx", server: "server/a.ts" };
  for (const [recordKind, record] of Object.entries(records)) for (const [sessionKind, session] of Object.entries({ null: null, none, web, desk, unprobed, uninstalled })) for (const [fileKind, file] of Object.entries(files)) {
    let expected = /^$/;
    if (["unprobed", "uninstalled"].some((kind) => [recordKind, sessionKind].includes(kind))) expected = /refused: visual QA cannot be checked because a provider cannot be read/;
    else if ([recordKind, sessionKind].includes(fileKind)) expected = /refused: visual QA is required \(1 changed file/;
    assert.match(localMerge({ session, record, files: [file] }), expected, `record ${recordKind}, session ${sessionKind}, ${file}`);
  }
});

test("ISS-14883 AC-7 a merge both sides require needs captures of each side's files", (t) => {
  const { root, declaring, merge } = remoteMerge(t);
  const [web, desk] = [declaring("apps/web/"), declaring("apps/desk/")];
  const files = ["apps/web/a.tsx", "apps/desk/a.tsx"];
  const capture = (paths) => {
    const record = capturedFindings(root, { head: HEAD, findings: [] }, paths);
    const findings = path.join(root, "findings.json");
    writeFileSync(findings, JSON.stringify(record));
    return { findings, body: visualQaSessionSection(record) };
  };
  for (const [session, record] of [[web, desk], [desk, web]]) {
    assert.equal(merge({ session, record, files, ...capture(files) }), "");
    for (const [held, missing] of [[0, 1], [1, 0]]) {
      assert.match(merge({ session, record, files, ...capture([files[held]]) }), new RegExp(`no current-head visual QA capture covers ${files[missing]}`));
    }
  }
  for (const [session, record] of [[web, { state: "none" }], [null, web]]) {
    assert.match(merge({ session, record, files: ["server/a.ts"], listed: 2 }), /GitHub listed only part/, "a list GitHub cut short is treated as changing UI");
  }
  assert.equal(merge({ session: web, record: desk, files: ["apps/web/notes.md"] }), "", "a Markdown-only change needs no visual QA");
});
