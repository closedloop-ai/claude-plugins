// Setup shared by the overflow tests: a fake DOM with only the surface inspectVisualQaOverflow reads, overflow
// entry and round builders, and a vibe worktree with base and head commits whose findings carry dispositions.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { encodePng } from "./png-diff.mjs";
import { visualQaBodySection } from "../../../lib/vibe/scripts/required-visual-qa.mjs";
import { localPlanPaths } from "../../../lib/vibe/scripts/session-artifact-paths.mjs";
import { recordAcceptedCritic } from "../../../lib/vibe/scripts/visual-critic-evidence.mjs";
import { evidenceFingerprint } from "../../../lib/handoff/scripts/handoff-evidence.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { makeHome } from "../../vibe/scripts/test-fixtures.mjs";
import { passingReviewReceipts } from "./handoff-review-test-fixture.mjs";

const FINDING_BRIEF = fileURLToPath(new URL("../../fleet-orchestrator/scripts/finding-brief.mjs", import.meta.url));

/** A layout-bearing element: only the DOM surface inspectVisualQaOverflow reads. */
export class Box {
  constructor(tag, { id = "", classes = [], style = {}, rect = [0, 0, 390, 20], client = [0, 0], scroll = null, parent = null } = {}) {
    Object.assign(this, { localName: tag, id, classList: classes, children: [], parentElement: parent, scrollLeft: 0, scrollTop: 0, clientLeft: 0, clientTop: 0 });
    this.style = { overflowX: "visible", overflowY: "visible", position: "static", direction: "ltr", ...style };
    [this.left, this.top, this.right, this.bottom] = rect;
    [this.clientWidth, this.clientHeight] = client;
    [this.scrollWidth, this.scrollHeight] = scroll ?? client;
    parent?.children.push(this);
  }
  getBoundingClientRect() { return { left: this.left, top: this.top, right: this.right, bottom: this.bottom }; }
  matches(selector) { return selector === `#${this.id}`; }
  contains(node) { for (let at = node; at; at = at.parentElement) if (at === this) return true; return false; }
  get offsetParent() { for (let at = this.parentElement; at; at = at.parentElement) if (at.style.position !== "static" || !at.parentElement) return at; return null; }
  querySelectorAll() { return this.children.flatMap((child) => [child, ...child.querySelectorAll("*")]); }
}

/** Run `run` with a 390x550 document whose body `build` fills, restoring the globals after. */
export function withDom(build, run) {
  const html = new Box("html", { client: [390, 550], scroll: [500, 550] });
  const body = new Box("body", { parent: html, rect: [0, 0, 390, 550] });
  build(body);
  const all = [html, ...html.querySelectorAll("*")];
  const saved = Object.fromEntries(["document", "getComputedStyle", "CSS", "innerWidth", "innerHeight"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, {
    document: { scrollingElement: html, documentElement: html,
      querySelectorAll: (selector) => selector === "*" ? all : all.filter((element) => selector === `#${element.id}`) },
    getComputedStyle: (element) => element.style, CSS: { escape: (value) => value }, innerWidth: 390, innerHeight: 550 });
  try { return run(); }
  finally { for (const [key, descriptor] of Object.entries(saved)) descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key]; }
}

export const FILE = "apps/app/board.tsx";

/** Write the capture PNGs every overflow findings file in `qa` names. */
export function writeCapturePngs(qa) {
  const png = encodePng({ width: 1, height: 1, data: Buffer.alloc(4) });
  for (const name of ["base.png", "base-far.png", "head.png", "head-far.png"]) writeFileSync(path.join(qa, name), png);
}

/** A blocking horizontal overflow entry for #board, `scrollWidth` wide, with `extra` fields over it. */
export const overflowEntry = (farEndPng, scrollWidth = 1200, extra = {}) => ({
  path: "#board", horizontal: true, vertical: false, scrollWidth, clientWidth: 390, scrollHeight: 550, clientHeight: 550,
  protruding: { x: { path: "#lane-4" } }, blocking: true, farEndPng, ...extra,
});

/** One visual QA round on `head` with a single capture of `target` at the given viewport holding `entries`. */
export const overflowRound = (id, head, png, entries, { target = "/board", width = 390, height = 550 } = {}) => ({ id, head, runtime: "web", captures: [{
  surface: "web", target, viewport: `${width}x${height}`, theme: "light", paths: [FILE], png,
  overflow: { width, height, checkedContainers: 2, entries },
}] });

/** Give a fixture the existing capture-guard and session records for one completed baseline. */
export function recordBaseline(worktree, sha, id = "base-1") {
  const git = (...args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8" }).trim();
  const ticket = "ISS-123";
  writeFileSync(path.join(git("rev-parse", "--absolute-git-dir"), "vibe-session.json"), JSON.stringify({ liveTicket: ticket, flagKeys: { surfaces: [] } }));
  const captures = path.resolve(worktree, git("rev-parse", "--git-common-dir"), "vibe-captures");
  mkdirSync(captures, { recursive: true });
  writeFileSync(path.join(captures, `${ticket}.json`), JSON.stringify({ ticket, version: 1, captures: [{ id, sha, main: true, status: "ok" }] }));
}

/**
 * A vibe worktree whose branch adds one UI file over a pushed main, a findings writer for its head whose head round
 * carries `disposition` (none when null) and cites a base round on `baseRoundHead`, the PR-create override path,
 * the finding brief and, with `gate`, a session record and review receipts so the handoff gate can record a witness.
 */
export function overflowSession(t, { gate: gated = false } = {}) {
  const { root, cleanup } = makeHome("vibe-qa-session-");
  t.after(cleanup);
  const worktree = path.join(root, "repo");
  const git = (...args) => execFileSync("git", ["-C", worktree, "-c", "user.email=test@example.com", "-c", "user.name=Test", ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "-b", "vibe/board", worktree]);
  writeFileSync(path.join(worktree, "README.md"), "base\n");
  git("add", ".");
  git("commit", "-qm", "older main");
  const older = git("rev-parse", "HEAD");
  writeFileSync(path.join(worktree, "README.md"), "new base\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  const origin = path.join(root, "origin.git");
  execFileSync("git", ["init", "--bare", "-q", origin]);
  git("remote", "add", "origin", origin);
  git("push", "-q", "origin", "HEAD:refs/heads/main");
  git("fetch", "-q", "origin");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  mkdirSync(path.join(worktree, "apps/app"), { recursive: true });
  writeFileSync(path.join(worktree, FILE), "board\n");
  git("add", ".");
  git("commit", "-qm", "board");
  const head = git("rev-parse", "HEAD");
  const qa = path.join(root, "qa");
  mkdirSync(qa);
  writeCapturePngs(qa);
  const entry = (farEndPng, disposition) => overflowEntry(farEndPng, 1200, disposition ? { disposition } : {});
  let written = 0;
  /** Findings whose head round cites a base round captured on `baseRoundHead`, or carries no disposition. */
  const findings = (baseRoundHead, disposition = "pre-existing: base-1") => {
    const file = path.join(qa, `findings-${written++}.json`);
    writeFileSync(file, JSON.stringify({ head, findings: [], rounds: [
      overflowRound("head-1", head, "head.png", [entry("head-far.png", disposition)]),
      overflowRound("base-1", baseRoundHead, "base.png", [entry("base-far.png")]),
    ] }));
    return file;
  };
  const body = path.join(root, "body.md");
  const section = (file) => visualQaBodySection(JSON.parse(readFileSync(file, "utf8")));
  let critic;
  let reportNumber = 0;
  /** Record fixture acceptance and expose the same fingerprint through the simulated fleet ledger. */
  const accept = (file) => {
    const report = path.join(root, `critic-${reportNumber++}.json`);
    writeFileSync(report, JSON.stringify({ source: { head }, findings: evidenceFingerprint(file) }));
    const fingerprint = evidenceFingerprint(report);
    recordAcceptedCritic(worktree, head, fingerprint);
    critic = { report: fingerprint, source: { head }, worktree, role: "visual-qa-critic", acceptedAt: "2026-01-01T00:00:00Z" };
  };
  /** The override path's `gh pr create` naming `file` inline, with the PR body's Visual QA section for that file. */
  const create = async (file) => {
    const { prCreateGuard } = await vibeCore("hooks/pr-create-guard.mjs");
    accept(file);
    writeFileSync(body, `Delivers ISS-123.\nVibe gate override: ISS-900: session record, handoff gate: exercise inline findings with no publication witness.\n\n${section(file)}\n`);
    return prCreateGuard({ cwd: worktree, session_id: process.env.CLAUDE_CODE_SESSION_ID, transcript_path: null,
      tool_input: { command: `VISUAL_QA_FINDINGS=${file} gh pr create --base main --title "ISS-123: Board" --body-file ${body}` } });
  };
  /** Write the session decision table with one row per id. */
  const table = (...ids) => {
    const file = localPlanPaths(worktree).decisionTable;
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, ["| Row ID | Outcome |", "| --- | --- |", ...ids.map((id) => `| ${id} | designed |`), ""].join("\n"));
  };
  /** The finding brief's PR body section for `file`: { status, stdout, stderr }. */
  const brief = (file, ...args) => spawnSync(process.execPath, [FINDING_BRIEF, root, "--findings", file, "--pr-body-section", ...args], { encoding: "utf8" });
  if (gated) recordBaseline(worktree, base);
  /** Run the handoff gate on `file` with a PR body holding `bodySection`; its refusal text, or "" once it records its witness. */
  const gate = async (file, bodySection = section(file), { acceptCritic = true, ticketText = "Show the board.\n", members = [] } = {}) => {
    const { recordHandoffGate } = await import("./handoff-gate.mjs");
    if (acceptCritic) accept(file);
    const gateBody = path.join(root, "gate-body.md");
    const named = ["ISS-123", ...members.map((entry) => entry.slice(0, entry.indexOf("=")))].join(", ");
    writeFileSync(gateBody, `Delivers ${named}.\n\n${bodySection.trim()}\n`);
    const runScript = () => ({ status: 0, stdout: JSON.stringify({ ok: true, blocking: { prBody: true, prEvidence: true } }), stderr: "" });
    // The gate's proof check reads the live ticket's body; the criteria audit itself is the simulated script's.
    const ticket = path.join(root, "ticket.md");
    writeFileSync(ticket, ticketText);
    // Reviews cover the source as it is now, so a decision-table edit between runs never stales them.
    const receipts = passingReviewReceipts(worktree);
    try { recordHandoffGate({ worktree, base: "main", body: gateBody, runs: receipts[0], receipts, ticket, audit: ticket, matrix: ticket, members, title: "ISS-123: Board", visualQa: file }, { runScript }); return ""; }
    catch (error) { return error.message; }
  };
  return { root, worktree, git, older, base, head, findings, create, table, brief, gate, accept, acceptedHelpers: () => critic ? { critic } : {} };
}
