import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { bump, mergeHistory } from "./storybook-version-merge.mjs";
import { git, makeHome, runNode } from "./test-fixtures.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "storybook-version-merge.mjs");
const VERSION_FILE = "apps/storybook/package.json";
const HISTORY = "apps/storybook/stories/start-here-version-history.stories.tsx";
const RULES = { release: { versionFile: VERSION_FILE, versionField: "version", historyFiles: ["apps/storybook/stories/start-here-version-history*"] } };
const entry = (version, summary) => `  {\n    version: "${version}",\n    summary: "${summary}",\n  },\n`;
const history = (...entries) => `const RELEASES = [\n${entries.join("")}];\n`;
const pkg = (version) => `{\n  "name": "storybook",\n  "version": "${version}",\n  "private": true\n}\n`;

test("bumps main's version by the session's own level", () => {
  assert.equal(bump("21.0.0", "minor"), "21.1.0");
  assert.equal(bump("21.0.0", "major"), "22.0.0");
  assert.equal(bump("21.0.3", "patch"), "21.0.4");
  assert.throws(() => bump("21.0.0", null), /not a bump/);
  const base = history(entry("20.0.0", "base"));
  const merged = mergeHistory(base, history(entry("20.1.0", "session"), entry("20.0.0", "base")), history(entry("21.0.0", "main"), entry("20.0.0", "base")), "20.1.0", "21.1.0");
  assert.equal(merged, history(entry("21.1.0", "session"), entry("21.0.0", "main"), entry("20.0.0", "base")));
  assert.equal(mergeHistory(base, history(entry("20.1.0", "session")), history(entry("21.0.0", "main"), entry("20.0.0", "base")), "20.1.0", "21.1.0"), null,
    "a session that also removed an entry is the writer's to resolve");
});

test("a Storybook release conflict preserves main's split history and inserts only the session entry", (t) => {
  const older = "apps/storybook/stories/start-here-version-history-older.ts";
  const baseEntry = entry("20.0.0", "base");
  const mainEntry = entry("21.0.0", "main");
  const sessionEntry = entry("20.1.0", "session");
  const importLine = 'import { OLDER } from "./start-here-version-history-older";\n';
  const currentHistory = (entries) => history(...entries).replace("\n];", "\n  ...OLDER,\n];");
  const archived = history(baseEntry).replace("const RELEASES", "export const OLDER");
  const merge = stagedMerge(t, "vibe-storybook-split-history-", {
    base: { [VERSION_FILE]: pkg("20.0.0"), [HISTORY]: history(baseEntry) },
    session: { [VERSION_FILE]: pkg("20.1.0"), [HISTORY]: history(sessionEntry, baseEntry) },
    main: { [VERSION_FILE]: pkg("21.0.0"), [HISTORY]: importLine + currentHistory([mainEntry]), [older]: archived },
  });
  const result = merge.result();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(readFileSync(path.join(merge.checkout, HISTORY), "utf8"),
    importLine + currentHistory([entry("21.1.0", "session"), mainEntry]));
  assert.equal(readFileSync(path.join(merge.checkout, older), "utf8"), archived);
  assert.equal(merge.run(["diff", "--name-only", "--diff-filter=U"]), "");
});

test("a main sync that conflicts only on the Storybook release files settles itself (ISS-13321)", (t) => {
  const home = makeHome("vibe-storybook-version-merge-");
  t.after(home.cleanup);
  const checkout = path.join(home.root, "wt");
  const run = (args) => git(checkout, args, home.home);
  const put = (file, text) => { mkdirSync(path.dirname(path.join(checkout, file)), { recursive: true }); writeFileSync(path.join(checkout, file), text); };
  git(home.root, ["init", "--quiet", "--initial-branch=main", checkout], home.home);
  put(".vibe/storybook-rules.json", JSON.stringify(RULES));
  put(VERSION_FILE, pkg("20.0.0"));
  put(HISTORY, history(entry("20.0.0", "base")));
  run(["add", "-A"]); run(["commit", "--quiet", "-m", "base"]);
  run(["checkout", "--quiet", "-b", "vibe/session"]);
  put(VERSION_FILE, pkg("20.1.0"));
  put(HISTORY, history(entry("20.1.0", "session"), entry("20.0.0", "base")));
  run(["commit", "--quiet", "-am", "session release"]);
  run(["checkout", "--quiet", "main"]);
  put(VERSION_FILE, pkg("21.0.0"));
  put(HISTORY, history(entry("21.0.0", "main"), entry("20.0.0", "base")));
  run(["commit", "--quiet", "-am", "main release"]);
  run(["checkout", "--quiet", "vibe/session"]);
  try { run(["merge", "--no-commit", "--no-ff", "main"]); } catch { /* the conflict this resolves */ }
  const result = runNode(SCRIPT, ["--worktree", checkout], home.home);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual([result.json.version, result.json.main, result.json.level], ["21.1.0", "21.0.0", "minor"]);
  assert.equal(JSON.parse(readFileSync(path.join(checkout, VERSION_FILE), "utf8")).version, "21.1.0");
  assert.equal(readFileSync(path.join(checkout, HISTORY), "utf8"), history(entry("21.1.0", "session"), entry("21.0.0", "main"), entry("20.0.0", "base")));
  assert.equal(run(["diff", "--name-only", "--diff-filter=U"]), "", "both files are resolved and staged");
});

/** A staged main merge where the session and main each committed `session` and `main` over `base`. */
function stagedMerge(t, prefix, { base, session, main }) {
  const home = makeHome(prefix);
  t.after(home.cleanup);
  const checkout = path.join(home.root, "wt");
  const run = (args) => git(checkout, args, home.home);
  const put = (files) => Object.entries(files).forEach(([file, text]) => {
    if (text === null) { rmSync(path.join(checkout, file)); return; }
    mkdirSync(path.dirname(path.join(checkout, file)), { recursive: true });
    writeFileSync(path.join(checkout, file), text);
  });
  git(home.root, ["init", "--quiet", "--initial-branch=main", checkout], home.home);
  put({ ".vibe/storybook-rules.json": JSON.stringify(RULES), ...base });
  run(["add", "-A"]); run(["commit", "--quiet", "-m", "base"]);
  run(["checkout", "--quiet", "-b", "vibe/session"]);
  put(session); run(["add", "-A"]); run(["commit", "--quiet", "-m", "session release"]);
  run(["checkout", "--quiet", "main"]);
  put(main); run(["commit", "--quiet", "-am", "main release"]);
  run(["checkout", "--quiet", "vibe/session"]);
  try { run(["merge", "--no-commit", "--no-ff", "main"]); } catch { /* a conflict, when the case has one */ }
  return { checkout, run, result: () => runNode(SCRIPT, ["--worktree", checkout], home.home) };
}

test("AC-21 a same-version clean merge of the version file bumps past main from the merge base, HEAD and MERGE_HEAD", (t) => {
  const merge = stagedMerge(t, "vibe-storybook-version-merge-same-", {
    base: { [VERSION_FILE]: pkg("20.0.0"), [HISTORY]: history(entry("20.0.0", "base")) },
    session: { [VERSION_FILE]: pkg("20.1.0"), [HISTORY]: history(entry("20.1.0", "session"), entry("20.0.0", "base")) },
    main: { [VERSION_FILE]: pkg("20.1.0"), [HISTORY]: history(entry("20.1.0", "main"), entry("20.0.0", "base")) },
  });
  assert.deepEqual(merge.run(["diff", "--name-only", "--diff-filter=U"]).split("\n"), [HISTORY], "only the Version History conflicts");
  const result = merge.result();
  assert.equal(result.status, 0, JSON.stringify(result.json) + result.stderr);
  assert.deepEqual([result.json.version, result.json.main, result.json.session, result.json.level], ["20.2.0", "20.1.0", "20.1.0", "minor"]);
  assert.equal(JSON.parse(readFileSync(path.join(merge.checkout, VERSION_FILE), "utf8")).version, "20.2.0");
  assert.equal(readFileSync(path.join(merge.checkout, HISTORY), "utf8"), history(entry("20.2.0", "session"), entry("20.1.0", "main"), entry("20.0.0", "base")));
  assert.equal(merge.run(["diff", "--name-only", "--diff-filter=U"]), "", "the release files are resolved and staged");
  assert.equal(merge.run(["diff", "--name-only"]), "", "nothing is left unstaged");
});

test("AC-21 a merge where nothing conflicts still bumps the session past a colliding main version", (t) => {
  const merge = stagedMerge(t, "vibe-storybook-version-merge-clean-", {
    base: { [VERSION_FILE]: pkg("20.0.0"), [HISTORY]: history(entry("20.0.0", "base")) },
    session: { [VERSION_FILE]: pkg("20.1.0"), [HISTORY]: history(entry("20.1.0", "session"), entry("20.0.0", "base")) },
    main: { [VERSION_FILE]: pkg("20.1.0") },
  });
  assert.equal(merge.run(["diff", "--name-only", "--diff-filter=U"]), "", "the merge has no conflict");
  const result = merge.result();
  assert.equal(result.status, 0, JSON.stringify(result.json) + result.stderr);
  assert.deepEqual([result.json.version, result.json.main, result.json.session], ["20.2.0", "20.1.0", "20.1.0"]);
  assert.equal(JSON.parse(readFileSync(path.join(merge.checkout, VERSION_FILE), "utf8")).version, "20.2.0");
  assert.equal(readFileSync(path.join(merge.checkout, HISTORY), "utf8"), history(entry("20.2.0", "session"), entry("20.0.0", "base")));
  assert.equal(merge.run(["diff", "--name-only"]), "", "the renumbered files are staged");
  const again = merge.result();
  assert.equal(again.status, 2, "a second run on the settled merge does not bump again");
  assert.match(again.json.reason, /the session did more than add its release entry/);
  assert.equal(JSON.parse(readFileSync(path.join(merge.checkout, VERSION_FILE), "utf8")).version, "20.2.0");

  const unmoved = stagedMerge(t, "vibe-storybook-version-merge-unmoved-", {
    base: { [VERSION_FILE]: pkg("20.0.0"), [HISTORY]: history(entry("20.0.0", "base")), "apps/app/page.tsx": "base\n" },
    session: { [VERSION_FILE]: pkg("20.1.0"), [HISTORY]: history(entry("20.1.0", "session"), entry("20.0.0", "base")) },
    main: { "apps/app/page.tsx": "main\n" },
  });
  const refused = unmoved.result();
  assert.equal(refused.status, 2, "a clean merge where main never moved the version has nothing to settle");
  assert.equal(refused.json.reason, "no Storybook release conflict or version collision to settle");
  assert.equal(JSON.parse(readFileSync(path.join(unmoved.checkout, VERSION_FILE), "utf8")).version, "20.1.0");
});

test("AC-21 a clean collision also renumbers a history file first added by the session", (t) => {
  const merge = stagedMerge(t, "vibe-storybook-version-merge-new-history-", {
    base: { [VERSION_FILE]: pkg("20.0.0") },
    session: { [VERSION_FILE]: pkg("20.1.0"), [HISTORY]: history(entry("20.1.0", "session")) },
    main: { [VERSION_FILE]: pkg("20.1.0") },
  });
  assert.equal(merge.run(["diff", "--name-only", "--diff-filter=U"]), "");
  const result = merge.result();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(readFileSync(path.join(merge.checkout, HISTORY), "utf8"), history(entry("20.2.0", "session")));
});

test("AC-21 a clean version file keeps the session's version when main did not move it, and a non-insert history edit is refused", (t) => {
  const kept = stagedMerge(t, "vibe-storybook-version-merge-kept-", {
    base: { [VERSION_FILE]: pkg("20.0.0"), [HISTORY]: history(entry("20.0.0", "base")) },
    session: { [VERSION_FILE]: pkg("20.2.0"), [HISTORY]: history(entry("20.2.0", "session"), entry("20.0.0", "base")) },
    main: { [HISTORY]: history(entry("19.9.9", "main note"), entry("20.0.0", "base")) },
  });
  assert.deepEqual(kept.run(["diff", "--name-only", "--diff-filter=U"]).split("\n"), [HISTORY], "only the Version History conflicts");
  const result = kept.result();
  assert.equal(result.status, 0, JSON.stringify(result.json) + result.stderr);
  assert.deepEqual([result.json.version, result.json.main, result.json.session], ["20.2.0", "20.0.0", "20.2.0"]);
  assert.equal(readFileSync(path.join(kept.checkout, HISTORY), "utf8"), history(entry("20.2.0", "session"), entry("19.9.9", "main note"), entry("20.0.0", "base")));

  const edited = stagedMerge(t, "vibe-storybook-version-merge-edited-", {
    base: { [VERSION_FILE]: pkg("20.0.0"), [HISTORY]: history(entry("20.0.0", "base")) },
    session: { [VERSION_FILE]: pkg("20.1.0"), [HISTORY]: history(entry("20.1.0", "session"), entry("20.0.0", "base, edited")) },
    main: { [VERSION_FILE]: pkg("20.1.0") },
  });
  const refused = edited.result();
  assert.equal(refused.status, 2);
  assert.match(refused.json.reason, /start-here-version-history\.stories\.tsx: the session did more than add its release entry/);
  assert.equal(JSON.parse(readFileSync(path.join(edited.checkout, VERSION_FILE), "utf8")).version, "20.1.0", "nothing is written before the refusal");
});

test("a conflict anywhere else is left to the writer", (t) => {
  const home = makeHome("vibe-storybook-version-merge-other-");
  t.after(home.cleanup);
  const checkout = path.join(home.root, "wt");
  const run = (args) => git(checkout, args, home.home);
  const put = (file, text) => { mkdirSync(path.dirname(path.join(checkout, file)), { recursive: true }); writeFileSync(path.join(checkout, file), text); };
  git(home.root, ["init", "--quiet", "--initial-branch=main", checkout], home.home);
  put(".vibe/storybook-rules.json", JSON.stringify(RULES));
  put("apps/app/page.tsx", "base\n");
  run(["add", "-A"]); run(["commit", "--quiet", "-m", "base"]);
  run(["checkout", "--quiet", "-b", "vibe/session"]);
  put("apps/app/page.tsx", "session\n"); run(["commit", "--quiet", "-am", "session"]);
  run(["checkout", "--quiet", "main"]);
  put("apps/app/page.tsx", "main\n"); run(["commit", "--quiet", "-am", "main"]);
  run(["checkout", "--quiet", "vibe/session"]);
  try { run(["merge", "--no-commit", "--no-ff", "main"]); } catch { /* the conflict under test */ }
  const result = runNode(SCRIPT, ["--worktree", checkout], home.home);
  assert.equal(result.status, 2);
  assert.match(result.json.reason, /conflicts outside the Storybook release files: apps\/app\/page\.tsx/);
});

test("a same-version merge renumbers the session entry in a moved history file", (t) => {
  const moved = "apps/storybook/stories/releases/december.ts";
  const prior = Array.from({ length: 12 }, (_, index) => entry(`20.0.${index}`, `Existing release ${index}`));
  const merge = stagedMerge(t, "vibe-history-moved-", {
    base: { [VERSION_FILE]: pkg("20.0.0"), [HISTORY]: history(...prior) },
    session: { [VERSION_FILE]: pkg("20.1.0"), [HISTORY]: null, [moved]: history(entry("20.1.0", "session"), ...prior) },
    main: { [VERSION_FILE]: pkg("20.1.0"), [HISTORY]: history(entry("20.1.0", "base branch"), ...prior) },
  });
  const result = merge.result();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(!existsSync(path.join(merge.checkout, HISTORY)));
  assert.equal(readFileSync(path.join(merge.checkout, moved), "utf8"),
    history(entry("20.2.0", "session"), entry("20.1.0", "base branch"), ...prior));
});
