// Proof fixtures shared by the test-integrity suites: setup only (a raw runner receipt for a proof, a changed-line stand-in); assertions stay in the suites.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { makeHome } from "../../vibe/scripts/test-fixtures.mjs";

export const COMMIT = "a".repeat(40);
const receipts = makeHome("test-integrity-receipts-");
export const RECEIPT_DIR = receipts.root;
process.on("exit", receipts.cleanup);
// Its own prefix, so a suite's own receipt counter in the same directory never names the same file.
let receiptNumber = 0;

/** Raw Vitest output for a summary: the runner header, the summary's own failure location and its source frame. */
export function runnerOutput(proof, source) {
  const summary = proof.mutationRun.assertionFailure;
  if (/^\s*FAIL\s|^\s*\d+\)\s+\[/m.test(summary)) return summary;
  const location = /([A-Za-z0-9_./-]+\.(?:test|spec|stories)\.[cm]?[jt]sx?):(\d+):(\d+)/.exec(summary);
  const lines = [` FAIL  ${proof.path} > ${proof.case}`, ...summary.split("\n")];
  if (location) {
    lines.push(` ❯ ${location[0]}`);
    const frame = location[1] === proof.path ? source.split("\n")[Number(location[2]) - 1] : undefined;
    if (frame !== undefined) lines.push(`  > ${location[2]}| ${frame}`, `     | ${" ".repeat(Number(location[3]) - 1)}^`);
  }
  return lines.join("\n");
}

export function withReceipt(input, source, mutation = ' void "intentional mutation";',
  { output = runnerOutput(input, source), restored = "Test Files 1 passed" } = {}) {
  const hash = value => createHash("sha256").update(value).digest("hex");
  const proof = { ...input, mutationRun: { ...input.mutationRun, assertionFailure: output } };
  const old = source.split("\n")[0];
  const mutationEdit = typeof mutation === "string" ? { old, new: `${old}${mutation}` } : mutation;
  const receipt = { candidate: proof.candidate, target: proof.path, command: proof.command,
    mutationExit: proof.mutationRun.exitCode, mutationOutput: proof.mutationRun.assertionFailure,
    restoredExit: 0, restoredOutput: restored, head: proof.commit,
    beforeSha256: hash(source), mutatedSha256: hash(source.split(mutationEdit.old).join(mutationEdit.new)), mutationEdit };
  const name = `fixture-proof-${receiptNumber++}.json`;
  const bytes = JSON.stringify(receipt);
  writeFileSync(path.join(RECEIPT_DIR, name), bytes);
  return { ...proof, rawReceipt: name, rawReceiptSha256: hash(bytes),
    restoredOutputSha256: hash(receipt.restoredOutput) };
}

/** A modified file whose diff adds `lineNumbers` (1-based) of `source`. */
export function changedLines(path, source, lineNumbers) {
  const lines = source.split("\n");
  return { file: { path, status: "M", hunks: [{ added: lineNumbers.map((line) => ({ line, text: lines[line - 1] })) }] }, source };
}

/** Source readers for fixtures with app and package-relative runner frames. */
export function workspaceRead(read) {
  return (file) => file === "pnpm-workspace.yaml" ? 'packages: ["apps/*", "packages/*"]' : read(file);
}
