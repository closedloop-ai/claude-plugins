// Shared setup for the storybook-version-merge suites: the release files and a staged main merge over them.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { git, makeHome, runNode } from "./test-fixtures.mjs";

export const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "storybook-version-merge.mjs");
export const VERSION_FILE = "apps/storybook/package.json";
export const HISTORY = "apps/storybook/stories/start-here-version-history.stories.tsx";
export const RULES = { release: { versionFile: VERSION_FILE, versionField: "version", historyFiles: ["apps/storybook/stories/start-here-version-history*"] } };
export const entry = (version, summary) => `  {\n    version: "${version}",\n    summary: "${summary}",\n  },\n`;
export const history = (...entries) => `const RELEASES = [\n${entries.join("")}];\n`;
export const pkg = (version) => `{\n  "name": "storybook",\n  "version": "${version}",\n  "private": true\n}\n`;

/** A staged main merge where the session and main each committed `session` and `main` over `base`. */
export function stagedMerge(t, prefix, { base, session, main }) {
  const home = makeHome(prefix);
  t.after(home.cleanup);
  const checkout = path.join(home.root, "wt");
  const run = (args) => git(checkout, args, home.home);
  const put = (files) => Object.entries(files).forEach(([file, text]) => {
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
