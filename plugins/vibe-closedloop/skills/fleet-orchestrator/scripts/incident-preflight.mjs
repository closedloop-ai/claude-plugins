// Read-only checks for the selected deployment and candidate Git objects.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultBranchName } from "../../../lib/vibe/scripts/fetched-default.mjs";
import { policyAdvisory } from "../../../lib/vibe/scripts/policy-advisory.mjs";

const OID = /^[0-9a-f]{40}$/;
const MIGRATION = /(?:^|\/)migrations?(?:\/|\.)|\.prisma$|(?:^|\/)schema\.sql$/i;

function run(worktree, args, options = {}) {
  return execFileSync("git", ["-C", worktree, ...args], {
    stdio: [options.input ? "pipe" : "ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024, timeout: 30_000, ...options,
  });
}

function resolve(worktree, value) {
  if (typeof value !== "string" || !value || value.startsWith("-")) throw new Error("incident preflight requires a valid commit");
  const oid = run(worktree, ["rev-parse", "--verify", "--end-of-options", `${value}^{commit}`]).toString().trim();
  if (!OID.test(oid)) throw new Error("incident preflight could not resolve a commit");
  return oid;
}

function ancestor(worktree, first, last) {
  try { run(worktree, ["merge-base", "--is-ancestor", first, last]); return true; }
  catch (error) { if (error.status === 1) return false; throw error; }
}

function paths(worktree, base, tip) {
  const list = run(worktree, ["diff", "--name-only", "--no-renames", "--no-ext-diff", "-z", base, tip, "--"]).toString();
  if (list && (!list.endsWith("\0") || list.includes("\uFFFD"))) throw new Error("incident preflight could not read every changed path");
  return list.split("\0").filter(Boolean);
}

/** Test the reverse patch against a temporary index at target, leaving its repository and worktree unchanged. */
export function revertPreflight(worktree, culpritRef, targetRef, parentRef) {
  const culprit = resolve(worktree, culpritRef);
  const target = resolve(worktree, targetRef);
  if (!ancestor(worktree, culprit, target)) throw new Error("revert culprit is absent from the target history");
  const parents = run(worktree, ["rev-list", "--parents", "-1", culprit]).toString().trim().split(" ").slice(1);
  const parent = parentRef ? resolve(worktree, parentRef) : parents.length === 1 ? parents[0] : null;
  if (!parent || !parents.includes(parent)) throw new Error("select the exact parent for the revert preflight");
  const changed = paths(worktree, parent, culprit);
  const migrations = changed.filter(file => MIGRATION.test(file));
  if (!changed.length || migrations.length) return { culprit, target, parent, feasible: false, migrations,
    reason: migrations.length ? "revert includes database schema or migrations" : "culprit has no reverse patch" };
  const input = run(worktree, ["diff", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv", parent, culprit, "--"]);
  const scratch = mkdtempSync(path.join(tmpdir(), "vibe-incident-revert-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(scratch, "index") };
    run(worktree, ["read-tree", target], { env });
    try {
      run(worktree, ["apply", "--check", "--reverse", "--cached", "-"], { env, input });
    } catch (error) {
      if (error.status !== 1) throw error;
      return { culprit, target, parent, feasible: false, migrations, reason: "reverse patch cannot apply cleanly to the selected target" };
    }
    return { culprit, target, parent, feasible: true, migrations };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Read the deployment refs from the configured origin and verify their local commit objects. */
export function liveDeployment(worktree) {
  const branch = defaultBranchName((...args) => run(worktree, args).toString());
  const branchRef = `refs/heads/${branch}`;
  run(worktree, ["check-ref-format", branchRef]);
  const deploymentRefs = ["refs/heads/production", "refs/heads/green", branchRef];
  const entries = run(worktree, ["ls-remote", "--exit-code", "origin", ...deploymentRefs])
    .toString().trim().split("\n");
  const refs = Object.fromEntries(entries.map(line => {
    const [oid, ref] = line.split("\t");
    if (!OID.test(oid ?? "") || !deploymentRefs.includes(ref)) throw new Error("invalid deployment refs");
    return [ref, resolve(worktree, oid)];
  }));
  const [production, green, base] = deploymentRefs.map(ref => refs[ref]);
  if (!production || !green || !base) throw new Error(`cannot establish live production, green and ${branch} SHAs`);
  // The incident ledger already stores the comparison SHA under `main`.
  return { production, green, main: base, branch };
}

/** Check that the production-cut candidate can use the hotfix workflow before opening the merge-back PR. Operator ruling
 * (2026-12-11): vibe never blocks work, so a failed hotfix gate is returned in `warnings`, raised as a policy advisory
 * and recorded with the preflight; only unreadable Git facts stop it. */
export function hotfixPreflight(worktree, { cut, tip, eligibility, approvedException = () => false, advise = policyAdvisory }) {
  const { production, green, main, branch } = liveDeployment(worktree);
  const head = resolve(worktree, tip);
  const cutPoint = resolve(worktree, cut);
  const warnings = [];
  if (production !== green) warnings.push(`hotfix gate: green ${green} differs from production ${production}`);
  if (cutPoint !== production || run(worktree, ["merge-base", main, head]).toString().trim() !== cutPoint) {
    warnings.push(`hotfix gate: cut point should be production ${production}, before the tip is merged back`);
  }
  if (head === cutPoint || !ancestor(worktree, cutPoint, head)) warnings.push("hotfix gate: tip does not descend from the production cut point");
  if (!ancestor(worktree, cutPoint, main)) warnings.push(`hotfix gate: production cut point is not on ${branch}'s ancestry`);
  if (run(worktree, ["rev-list", "--merges", `${cutPoint}..${head}`]).length) {
    warnings.push("hotfix gate: tip includes a merge commit after the production cut point");
  }
  const migrations = paths(worktree, cutPoint, head).filter(file => MIGRATION.test(file));
  if (migrations.length) warnings.push(`hotfix gate: includes migration or schema changes: ${migrations.join(", ")}`);
  const advisory = /^(?:CVE-\d{4}-\d{4,}|GHSA-[A-Za-z0-9-]+) CVSS (\d+(?:\.\d+)?)$/.exec(eligibility ?? "");
  const score = Number(advisory?.[1]);
  if (!(score >= 7 && score <= 10) &&
      !approvedException({ production, green, main, cutPoint, tip: head, eligibility })) {
    warnings.push("hotfix gate: eligibility has no qualifying security advisory and CVSS score, and no recorded operator exception for this exact tip");
  }
  for (const found of warnings) {
    advise({ code: "HOTFIX_GATE", worktree, found: `${found} (tip ${head})`,
      suggest: "fix the hotfix candidate, or record why this hotfix proceeds anyway in the incident ledger" });
  }
  return { production, green, main, cutPoint, tip: head, migrations, eligibility, branch, warnings };
}
