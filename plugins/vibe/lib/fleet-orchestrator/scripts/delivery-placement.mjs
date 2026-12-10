import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { defaultHome } from "./fleet-home.mjs";
import { resolveWorkDir } from "../../codex-fleet-monitor/scripts/work-dir.mjs";
import { githubRepository } from "../../vibe/scripts/github-remote.mjs";
import { boundWriterProgram, OwningFleetBoardError, readFleetBoard } from "./chat-binding.mjs";

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MARKER = /^\s*(?:[-*]\s+)?Delivery placement:\s*(.+?)\s*$/;
const HELP = "record one Delivery placement line using one of these forms: "
  + "`Delivery placement: unit <name>`, `Delivery placement: open PR #<number>`, or "
  + "`Delivery placement: unrelated: fixes the CLI and does not affect the composer unit`.";

/** GitHub identity of the target checkout, with no network access. */
export function deliveryRepository(cwd) {
  try {
    return githubRepository(execFileSync("git", ["-C", cwd, "config", "--get", "remote.origin.url"], {
      encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"],
    }).trim());
  } catch { return null; }
}

function openPullRequest(repository, number) {
  try {
    const state = execFileSync("gh", ["pr", "view", number, "--repo", repository, "--json", "state", "--jq", ".state"], {
      encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return state === "OPEN" ? true : ["MERGED", "CLOSED"].includes(state) ? false : null;
  } catch { return null; }
}

/** Resolve this chat's own fleet board. Unknown or corrupt program state is not an empty board. */
function readDeliveryBoard(chat, env = process.env, worktree) {
  const writerProgram = boundWriterProgram(worktree, chat, env, { requireBoard: true });
  const home = defaultHome(env, chat);
  if (!writerProgram && !existsSync(home)) return {};
  const { dir } = writerProgram || resolveWorkDir(home, { chat, env });
  const file = path.join(dir, "board.json");
  try { return writerProgram || existsSync(file) ? readFleetBoard(file) : {}; }
  catch (error) {
    if (writerProgram) throw new OwningFleetBoardError("the owning fleet board could not be read", { cause: error });
    throw error;
  }
}

/** Whether the fleet board for this chat already has a pull request on this checkout or repository branch. */
export function fleetRowHasPullRequest({ cwd, branch, chat, env = process.env }) {
  try {
    const worktree = realpathSync(cwd);
    const repository = deliveryRepository(cwd)?.toLowerCase();
    const { writers } = readDeliveryBoard(chat, env, worktree);
    return Object.values(writers ?? {}).some((row) => {
      if (!row?.pr || row.retiredAt) return false;
      if (branch && row.branch === branch && repository && row.repo?.toLowerCase() === repository) return true;
      if (!row.worktree || row.where === "remote") return false;
      try { return realpathSync(row.worktree) === worktree; } catch { return false; }
    });
  } catch { return false; }
}

function recordedPlacements(content) {
  const entries = [];
  let fence = null;
  for (const line of String(content ?? "").split(/\r?\n/)) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = null;
    } else if (!fence) {
      const record = MARKER.exec(line)?.[1];
      if (record) entries.push(record);
    }
  }
  return entries;
}

/** The single creation boundary for tracker issues and new PRs in a delivery session. */
export function deliveryPlacementProblem({ content, repository, sourceRepository, operation, board,
  chat, env = process.env, worktree, isOpenPullRequest = openPullRequest }) {
  const placements = recordedPlacements(content);
  if (placements.length !== 1) return HELP;
  if (!REPO.test(repository ?? "")) return "delivery placement needs the target GitHub repository";
  const [line] = placements;
  const reason = /^unrelated:\s*(\S.*)$/i.exec(line)?.[1];
  if (reason && /^none\.?$/i.test(reason)) return HELP;
  const repo = repository.toLowerCase();
  const crossRepositoryIssue = operation === "issue" && REPO.test(sourceRepository ?? "") && sourceRepository.toLowerCase() !== repo;
  if (crossRepositoryIssue && reason) return null;

  try { board ??= readDeliveryBoard(chat, env, worktree); }
  catch (error) {
    return reason && !(error instanceof OwningFleetBoardError) ? null
      : "the current fleet board could not be read; verify delivery placement against the bound program";
  }

  const units = Object.entries(board.units ?? {}).filter(([, unit]) => {
    const owner = unit.repo ?? board.writers?.[unit.writer]?.repo;
    return !unit.closed && (!owner || owner.toLowerCase() === repo);
  });
  const unitName = /^unit\s+([\w.-]+)$/i.exec(line)?.[1];
  if (unitName) {
    const unit = units.find(([name]) => name === unitName)?.[1];
    if (!unit) return `unit ${unitName} is not open for ${repository}`;
    const existing = String(board.writers?.[unit.writer]?.pr ?? "").replace(/^#/, "");
    if (operation === "pull-request" && /^\d+$/.test(existing)) {
      const open = isOpenPullRequest(repository, existing);
      if (open !== false) return open === true
        ? `open PR #${existing} already delivers unit ${unitName}; add the work to that pull request`
        : `the recorded PR #${existing} for unit ${unitName} could not be verified; check it before opening another`;
    }
    return null;
  }
  const number = /^open PR #(\d+)$/i.exec(line)?.[1];
  if (number) {
    if (!isOpenPullRequest(repository, number)) return `PR #${number} could not be verified open for ${repository}`;
    return operation === "pull-request" ? `open PR #${number} already takes this work; add it there` : null;
  }
  if (!reason) return HELP;
  const named = new Set(reason.match(/[A-Za-z0-9_.-]+/g) ?? []);
  const omitted = units.map(([name]) => name).filter((name) => !named.has(name) && !named.has(`${name}.`));
  return omitted.length ? `state why the work is unrelated to these in-flight units for ${repository}: ${omitted.join(", ")}` : null;
}

/**
 * The placement-line half of `deliveryPlacementProblem`, which needs no board: the handoff gate checks it when it
 * records the body, so a line added afterwards never changes the gated body. The board half runs at PR creation.
 */
export function placementLineProblem(content) {
  return recordedPlacements(content).length === 1 ? null : HELP;
}
