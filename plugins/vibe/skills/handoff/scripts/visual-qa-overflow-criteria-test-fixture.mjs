// The session the criterion-citation tests share: one whose gate reads a ticket body and a recorded member's body.
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sessionBinding } from "../../../lib/vibe/scripts/provider.mjs";
import { visualQaBodySection } from "../../../lib/vibe/scripts/required-visual-qa.mjs";
import { absoluteGitDir } from "../../../lib/vibe/scripts/session-record.mjs";
import { mergeProblem } from "../../../hooks/merge-guard.mjs";
import { readyVisualQa } from "../../fleet-orchestrator/scripts/board-release.mjs";
import { FILE, overflowSession } from "./visual-qa-overflow-test-fixture.mjs";

export const TICKET = "## Acceptance criteria\n\n- [ ] AC-1: The board scrolls sideways on a phone.\n- [ ] AC-2: The header stays put.\n";
const MEMBER = "## Acceptance criteria\n\n- [ ] The lanes keep their width.\n";
export const NO_VERDICT = /unintended overflow.*the handoff gate recorded no verdict/;

/** A session whose gate reads a ticket body and one recorded member body, with every later reader of its verdict. */
export function criteriaSession(t) {
  const session = overflowSession(t, { gate: true });
  const member = path.join(session.root, "member.md");
  writeFileSync(member, MEMBER);
  const bodies = ["--ticket", path.join(session.root, "ticket.md"), "--member", `ISS-1=${member}`];
  session.table("DT-BOARD-2");
  const sessionRecord = path.join(absoluteGitDir(session.worktree), "vibe-session.json");
  writeFileSync(sessionRecord, JSON.stringify({ ...JSON.parse(readFileSync(sessionRecord, "utf8")), memberTickets: ["ISS-1"] }));
  const gate = (file, members = [`ISS-1=${member}`]) => session.gate(file, undefined, { ticketText: TICKET, members });
  const merge = (file) => {
    const record = JSON.parse(readFileSync(file, "utf8"));
    const gh = (args) => {
      if (args[0] === "api") return "operator\n";
      if (args.includes("files,changedFiles,headRefOid,body")) return JSON.stringify({ files: [{ path: FILE }], changedFiles: 1, headRefOid: session.head, body: visualQaBodySection(record) });
      return JSON.stringify({ author: { login: "operator" }, headRefName: "vibe/board" });
    };
    return mergeProblem(`VISUAL_QA_FINDINGS=${file} gh pr merge 7 --squash --auto`, gh, { cwd: session.worktree, environment: {}, binding: sessionBinding(session.worktree) }) ?? "";
  };
  const board = (file, row, options) => {
    try {
      readyVisualQa({ worktree: session.worktree, ...row }, session.head, file, session.acceptedHelpers(), options);
      return "";
    } catch (error) { return error.message; }
  };
  const readRemote = (args) => execFileSync(args[0], args.slice(1), { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  /** The readers that have the session decision table. */
  const local = async (file) => ({ create: (await session.create(file))?.reason ?? "", board: board(file) });
  /** Each later reader's refusal text, or "" when it accepts. */
  const later = async (file) => ({
    merge: merge(file),
    create: (await session.create(file))?.reason ?? "",
    board: board(file),
    remoteBoard: board(file, { where: "remote", branch: "vibe/board" }, { readRemote }),
  });
  const refused = async (file, expected, why) => {
    for (const [reader, refusal] of Object.entries(await later(file))) assert.match(refusal, expected, `${reader} refuses ${why}`);
  };
  return { ...session, gate, bodies, board, local, later, refused };
}
