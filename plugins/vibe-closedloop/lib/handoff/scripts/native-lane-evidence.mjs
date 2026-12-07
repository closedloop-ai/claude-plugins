// The native runner posts this status only after attesting its clean, unchanged head.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { git } from "../../vibe/scripts/session-record.mjs";
import { githubRepository } from "../../vibe/scripts/github-remote.mjs";
import { regularJson, writeAtomic } from "../../vibe/scripts/owned-state.mjs";
import { boundWith, installedProviders, sessionBinding } from "../../vibe/scripts/provider.mjs";
import { capturedJson } from "../../vibe/scripts/captured-json.mjs";

const CONTEXT = "local-ci/validated";
const MAX_LEDGER_BYTES = 64 * 1024 * 1024;

/** The provider already declares its native lane planner and Desktop lane. */
export function nativeCiRecipe(worktree, binding) {
  try {
    const origin = git(worktree, ["config", "--get", "remote.origin.url"]);
    const bound = binding ?? sessionBinding(worktree);
    const providers = bound ? [boundWith(bound, "recipes")] : installedProviders({ cwd: worktree });
    for (const provider of providers) {
      const data = provider?.contract?.data;
      const remote = data?.memory?.repository?.remote;
      if (typeof remote !== "string" || !new RegExp(remote).test(origin)) continue;
      const report = data.recipes?.prEvidence?.laneReport;
      const desktop = data.recipes?.mainSync?.desktopLane;
      if (typeof report !== "string" || !/^[\w:/.-]+(?: [\w:/.-]+)*$/.test(report)) continue;
      const argv = [...report.split(" "), "--exec"];
      return { argv, command: argv.join(" "), desktop: desktop ? ["pnpm", "--dir", desktop.dir, desktop.script].join(" ") : null };
    }
  } catch { /* An unresolved provider cannot witness the repository's native Desktop lane. */ }
  return null;
}

const digest = text => createHash("sha256").update(text).digest("hex");

function nativeRow(line, head) {
  try {
    const row = JSON.parse(line);
    if (row?.schema !== 1 || row.kind !== "test-lanes" || row.headSha !== head || row.outcome !== "pass" ||
        !Array.isArray(row.lanes) || !Array.isArray(row.laneSet) || !row.laneSet.every(name => typeof name === "string") ||
        !/^\d{4}-\d{2}-\d{2}T\d\d:\d\d:\d\dZ$/.test(row.ts ?? "") || !row.machine?.trim()) return null;
    const lanes = [...row.laneSet].sort();
    const hash = digest(JSON.stringify(lanes));
    if (row.laneSetHash !== hash || new Set(lanes).size !== lanes.length || row.lanes.length !== lanes.length ||
        row.lanes.map(lane => lane?.lane).sort().some((lane, i) => lane !== lanes[i]) ||
        !row.lanes.every(lane => lane.outcome === "green")) return null;
    return { row, line, id: digest(line), locator: `lanes:${hash} ledger:${row.ts}@${row.machine}`.slice(0, 140) };
  } catch { return null; }
}

/** Read the runner's own passing rows while retaining the exact bytes used to identify each row. */
export function nativeLaneRows(worktree, head) {
  const file = path.join(commonGitDir(worktree), "local-ci-telemetry.jsonl");
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_LEDGER_BYTES) return [];
    return readFileSync(file, "utf8").split("\n").map(line => nativeRow(line, head)).filter(Boolean);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

const commonGitDir = worktree => git(worktree, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
const transportedRuns = (worktree, head) => path.join(commonGitDir(worktree), "vibe-native-ci-transport", head);
const transportedRunPath = (worktree, head, id) => path.join(transportedRuns(worktree, head), `${id}.json`);

function transportedRows(worktree, head) {
  const dir = transportedRuns(worktree, head);
  try {
    return readdirSync(dir).flatMap(name => {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) return [];
      try {
        const receipt = regularJson(path.join(dir, name));
        const candidate = nativeRow(receipt.ledgerLine, head);
        return candidate && name === `${candidate.id}.json` && receipt.row === candidate.id ? [candidate] : [];
      } catch { return []; }
    });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

/** Return only a unique ledger row identified by the head's latest successful native status. */
export function attestedNativeLanes(worktree, head, incoming = null) {
  if (!/^[a-f0-9]{40}$/.test(head ?? "")) return [];
  let rows;
  try {
    const local = nativeLaneRows(worktree, head);
    const transported = new Map(transportedRows(worktree, head).map(candidate => [candidate.id, candidate]));
    if (incoming) transported.set(incoming.id, incoming);
    for (const { id } of local) transported.delete(id);
    rows = [...local, ...transported.values()];
  } catch { return []; }
  if (!rows.length) return [];
  let repository;
  try { repository = githubRepository(git(worktree, ["config", "--get", "remote.origin.url"])); } catch { return []; }
  if (!repository) return [];
  const queried = spawnSync("gh", ["api", "--paginate", "--slurp", `repos/${repository}/commits/${head}/statuses?per_page=100`],
    { cwd: worktree, encoding: "utf8", timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
  if (queried.status !== 0) return [];
  try {
    const all = capturedJson(queried.stdout);
    if (!Array.isArray(all)) return [];
    const status = all.flat().find(entry => entry?.context === CONTEXT);
    if (status?.state !== "success" || typeof status.creator?.login !== "string") return [];
    const witnessed = rows.filter(({ locator }) => locator === status.description);
    return witnessed.length === 1 ? witnessed : [];
  } catch { return []; }
}

export function nativeWitnessPath(worktree, id, capture = false) {
  if (!/^[a-f0-9]{64}$/.test(id ?? "")) throw new Error("a native capture ID is required");
  return path.join(commonGitDir(worktree), capture ? "vibe-native-ci-captures" : "vibe-native-ci", `${id}.json`);
}

function selectorReceipt(receipt, head, id, command, keys) {
  return receipt?.head === head && receipt.row === id && receipt.command === command &&
    receipt.selectorAtRunner === true && typeof receipt.displayless === "boolean" &&
    keys.every(key => Object.hasOwn(receipt.selectors ?? {}, key) &&
      (receipt.selectors[key] === null || typeof receipt.selectors[key] === "string"));
}

/** Record a transported row and its selectors together after verifying GitHub from the PR checkout. */
export function acceptTransportedNativeRun(worktree, head, command, keys, receipt) {
  const candidate = nativeRow(receipt?.ledgerLine, head);
  if (!candidate || !selectorReceipt(receipt, head, candidate.id, command, keys) ||
      !attestedNativeLanes(worktree, head, candidate).some(({ id }) => id === candidate.id)) {
    throw new Error("the fleet native run and GitHub local-ci/validated attestation do not match the requested head");
  }
  writeAtomic(transportedRunPath(worktree, head, candidate.id), receipt);
}

/** A native status does not attest the ambient selector values. They come from the witnessing launcher. */
export function nativeSelectorWitness(worktree, head, id, command, keys) {
  for (const file of [nativeWitnessPath(worktree, id), transportedRunPath(worktree, head, id)]) {
    try {
      const receipt = regularJson(file);
      if (selectorReceipt(receipt, head, id, command, keys) && receipt.displayless) return receipt.selectors;
    } catch { /* Missing or malformed selector evidence proves nothing. */ }
  }
  return null;
}
