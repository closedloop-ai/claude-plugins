import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const HARNESS_IDS = { CLAUDE_CODE_SESSION_ID: "fixture-claude", CODEX_THREAD_ID: "fixture-codex" };

/** Record fake ancestry reads without walking the test runner's actual parent processes. */
export function fakePs(t, responses) {
  const dir = mkdtempSync(path.join(tmpdir(), "vibe-fake-ps-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const count = path.join(dir, "count");
  writeFileSync(count, "");
  writeFileSync(path.join(dir, "ps"), `#!/bin/sh
printf '%s\\n' "$3" >> '${count}'
case "$3" in
${Object.entries(responses).map(([pid, result]) => `  -p${pid}) printf '%s\\n' '${result}';;`).join("\n")}
  *) exit 1;;
esac
`, { mode: 0o755 });
  const originalPath = process.env.PATH;
  process.env.PATH = [dir, originalPath].filter(Boolean).join(path.delimiter);
  t.after(() => { if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath; });
  return () => readFileSync(count, "utf8").split("\n").filter(Boolean);
}
