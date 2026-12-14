// The owner test rule on comment-only and whitespace-only UI edits (ISS-14883 AR).
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { bindProviderInProcess } from "../../vibe/scripts/test-fixtures.mjs";
import { run } from "./diff-rules-test-fixture.mjs";
import { commentlessAst, commentlessEvaluatedAst } from "../../vibe/scripts/dist/qa-impact-parser.mjs";

// The owner test rule is the bound provider's; these run bound to the provider this repository ships.
bindProviderInProcess(after);

test("ISS-14883 AC-3 AC-4 the owner test rule ignores comment-only and whitespace-only UI edits and still fires on code", (t) => {
  const appOwner = "packages/app/AGENTS.md";
  const desktopOwner = "apps/desktop/AGENTS.md";
  const surface = "packages/app/documents/components/move-dialog.tsx";
  const list = "packages/app/documents/components/move-list.tsx";
  const dialog = [
    "// Moves a document between folders.",
    "export const Dialog = ({ open }: { open: boolean }) => (",
    "  <div>",
    "    <button disabled={!open}>Move</button>",
    "    <p>",
    "      Move it",
    "      here",
    "    </p>",
    "  </div>",
    ");",
    "",
  ].join("\n");
  const listSource = "export const List = ({ items }: { items: string[] }) => <ul>{items.map((item) => <li key={item}>{item}</li>)}</ul>;\n";
  const base = {
    [appOwner]: "### E2E Coverage\nUI bug fix ⇒ regression e2e that would fail without the fix.\n",
    [desktopOwner]: "### E2E Coverage\na `packages/app` surface needs this Electron spec and the web `e2e/` spec.\n",
    [surface]: dialog,
    [list]: listSource,
  };
  const ownerFindings = (head) => run(t, { base, head, changeLog: "Request kind: bug fix\n" }).blocking
    .filter((finding) => finding.rule === "owner-test-rule");
  const oneToken = ownerFindings({ [surface]: dialog.replace("disabled={!open}", "disabled={open}") });
  assert.equal(oneToken.length, 2, "a one-token code change in the UI component still needs both shells' regression tests");
  const commentOnly = dialog.replace("// Moves a document between folders.", "// Moves a document; its props type now lives in move-types.ts.");
  assert.deepEqual(ownerFindings({ [surface]: commentOnly }), [], "a comment-only edit raises no owner-test finding");
  assert.deepEqual(ownerFindings({ [surface]: dialog.replace("  <div>\n", "  <div>\n    {/* The button stays mounted while closed. */}\n") }), [],
    "an added own-line JSX comment is comment-only");
  assert.deepEqual(ownerFindings({ [surface]: dialog.replace(/^ {2}/gm, "    ").replace("export const Dialog = ({ open }: { open: boolean }) => (", "export const Dialog = ({ open }: {\n  open: boolean;\n}) => (") }), [],
    "a reindent of code and JSX is whitespace-only");
  assert.equal(ownerFindings({ [surface]: dialog.replace("      Move it\n", "      Move it\n      {/* note */}\n") }).length, 2,
    "a JSX comment that splits text changes the rendered text, so it is code");
  const mixed = ownerFindings({ [surface]: commentOnly, [list]: listSource.replace("key={item}", "key={`${item}-row`}") });
  assert.equal(mixed.length, 2, "a comment edit beside a code edit in another UI file still fires");
  assert.deepEqual([...new Set(mixed.map((finding) => finding.file))], [list], "the finding names the code-changed file");
});

test("ISS-14883 AC-3 the comment-only comparison reads every layout from syntax, and commentlessAst keeps its base output", () => {
  const file = "packages/app/documents/components/note.tsx";
  const source = [
    "// lead",
    "export const D = ({ open }: { open: boolean }) => (",
    "  <>",
    "    {/* note */}",
    "    <b>x</b>",
    "    <p>",
    "      Move it",
    "      here",
    "    </p>",
    "  </>",
    ");",
    'const q = "a";',
    "",
  ].join("\n");
  const same = (edited) => commentlessEvaluatedAst(file, edited) === commentlessEvaluatedAst(file, source);
  assert.equal(commentlessEvaluatedAst(file, source),
    'export const D = ({ open }: {\n    open: boolean;\n}) => (<><b>x</b><p>Move it here</p></>);\nconst q = "a";\n');
  assert.equal(same(source.replace("// lead", "// @ts-expect-error lead")), true, "a comment or directive edit");
  assert.equal(same(source.replace("    {/* note */}\n", "")), true, "a removed JSX comment child");
  assert.equal(same(source.replace(/^ {2}/gm, "    ")), true, "a reindent of code and JSX");
  assert.equal(same(source.replace(/\n/g, "\r\n")), true, "CRLF line ends");
  assert.equal(same(source.replace("Move it\n", "Move it\n      {/* split */}\n")), false, "a comment that splits JSX text");
  assert.equal(same(source.replace("<b>x</b>", "<b>y</b>")), false, "a one-token change");
  assert.equal(same(source.replace("<b>x</b>", "<b>x </b>")), false, "single-line JSX whitespace is kept as written");
  assert.equal(same(source.replace('q = "a"', 'q = "a "')), false, "a string literal's whitespace");
  assert.equal(commentlessEvaluatedAst("packages/app/theme.css", "a {}\n"), null, "not JavaScript or TypeScript");
  assert.equal(commentlessEvaluatedAst(file, "const ="), null, "a parse error");
  assert.equal(commentlessAst(file, source),
    'export const D = ({ open }: {\n    open: boolean;\n}) => (<>\n    \n    <b>x</b>\n    <p>\n      Move it\n      here\n    </p>\n  </>);\nconst q = "a";\n',
    "commentlessAst still prints JSX children as written");
});
