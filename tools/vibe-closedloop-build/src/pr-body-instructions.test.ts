// @vibe-test-reads plugins/vibe/
// @vibe-test-reads plugins/vibe-closedloop-provider/
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildClosedLoopVibe, DEFAULT_PATHS, sourceFiles } from "./build.js";

// Body lines gates once required. Their evidence now lives in the session record and the ticket.
const BODY_LINE = /Vibe gate override:|Overlap unavailable:|Frozen render: not run under|Path authorization:|--pr-body-section/;
const BODY = /\b(?:PR|pull request)(?:'s)? body\b|\bthe body\b|\bbody (?:under|lists|carries|names|says)\b/i;
const INTERNAL = /Vibe gate override|Overlap unavailable|Known main failures|Frozen render: not run under|Path authorization:|--pr-body-section|Engineering review|Visual QA section|review pass(?:es)?\b|findings ledger|mutation proofs?|lane keys?\b/i;

/** Each sentence of the Markdown files that puts internal procedure in a pull request body. */
function bodyInstructions(root: string, files: string[]): string[] {
  return files.filter((file) => file.endsWith(".md")).flatMap((file) => {
    const text = readFileSync(join(root, file), "utf8");
    const sentences = text.split(/\n\s*\n|\n(?=\s*(?:[-*]|\d+\.)\s)/)
      .flatMap((block) => block.replace(/\s+/g, " ").split(/(?<=[.;!?])\s+(?=[A-Z`"(*])/));
    return sentences.filter((sentence) => BODY_LINE.test(sentence) || (BODY.test(sentence) && INTERNAL.test(sentence)))
      .map((sentence) => `${file}: ${sentence.trim()}`);
  });
}

describe("pull request body instructions", () => {
  let scratch = "";
  let built = "";
  beforeAll(() => {
    scratch = mkdtempSync(join(tmpdir(), "vibe-body-instructions-"));
    built = join(scratch, "vibe");
    buildClosedLoopVibe({ ...DEFAULT_PATHS, output: built });
  });
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  it("keep internal procedure out of the body in both editions", () => {
    expect(bodyInstructions(DEFAULT_PATHS.source, sourceFiles(DEFAULT_PATHS.source))).toEqual([]);
    expect(bodyInstructions(built, readdirSync(built, { recursive: true, encoding: "utf8" }))).toEqual([]);
  });
});
