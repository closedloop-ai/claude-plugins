import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { TextDecoder } from "node:util";
import { capturedJson } from "../../vibe/scripts/captured-json.mjs";
import { provenanceProblem } from "../../vibe/scripts/cloud-repository.mjs";
import { fetchedDefaultBranch } from "../../vibe/scripts/fetched-default.mjs";
import { githubRepository } from "../../vibe/scripts/github-remote.mjs";
import { boundWith, installedProviders, sessionBinding } from "../../vibe/scripts/provider.mjs";
import { git } from "../../vibe/scripts/session-record.mjs";
import { laneExecutionProblem } from "./lane-execution-evidence.mjs";

export const NATIVE_RECEIPT_SCHEMA = "vibe.lane-receipt/1";
export const NATIVE_RECEIPT_CONTEXT = "local-ci/vibe-receipt-v1";
export const NATIVE_RECEIPT_RECIPE = "native:test-lanes";
export const NATIVE_RECEIPT_DIRECTORY = "vibe-lane-receipts";
const MAX_RECEIPT_BYTES = 1024 * 1024;
const WORKFLOW_RECEIPT_SCHEMA = "vibe.workflow-receipt/1";
const WORKFLOW_RECEIPT_CONTEXT = "local-ci/vibe-workflow-receipt-v1";
const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const RUN_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const LOGIN = /^[a-z0-9][a-z0-9-]{0,38}$/i;
const PACKAGE = /^(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/i;
const WRITE_PERMISSIONS = new Set(["write", "maintain", "admin"]);
const SURFACES = new Set(["package", "desktop", "web", "other"]);
const MODES = new Set(["executed", "replayed", "not-run"]);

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

const hash = bytes => createHash("sha256").update(bytes).digest("hex");
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const nonempty = value => typeof value === "string" && value.trim() !== "";
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;

function sameIssuer(value, issuer) {
  return value?.id === issuer.id && typeof value.login === "string"
    && value.login.toLowerCase() === issuer.login.toLowerCase();
}

function validSpec(name) {
  return nonempty(name) && !name.includes("\0") && !name.includes("\\")
    && !path.posix.isAbsolute(name) && name === path.posix.normalize(name) && !name.split("/").includes("..");
}

function validSelection(value, surface) {
  if (!object(value) || (value.mode !== "full" && value.mode !== "targeted")
      || !object(value.selectors) || !Object.values(value.selectors).every(entry => typeof entry === "string")
      || !Array.isArray(value.specs) || !value.specs.every(validSpec) || new Set(value.specs).size !== value.specs.length) return false;
  const selectorCount = Object.keys(value.selectors).length;
  // The ordinary Web suite excludes the separately reported quarantine tests.
  const defaultWebSelection = surface === "web" && selectorCount === 2
    && value.selectors.E2E_QUARANTINE_TAG === "@quarantine" && value.selectors.E2E_QUARANTINE_SIGNAL_PASS === "0";
  if (value.mode === "full" && (value.specs.length !== 0 || (selectorCount !== 0 && !defaultWebSelection))) return false;
  const shard = value.shard;
  return shard === null || (object(shard) && positiveInteger(shard.index) && positiveInteger(shard.total)
    && shard.index <= shard.total);
}

function validPlan(leg) {
  return object(leg) && nonempty(leg.id) && SURFACES.has(leg.surface) && nonempty(leg.script)
    && Array.isArray(leg.packages) && leg.packages.every(name => typeof name === "string" && PACKAGE.test(name))
    && new Set(leg.packages).size === leg.packages.length && (leg.surface !== "package" || leg.packages.length > 0)
    && validSelection(leg.selection, leg.surface);
}

/** The plan and the completion receipt use the same structured leg identity. */
export function validNativePlan(legs) {
  return Array.isArray(legs) && legs.every(validPlan) && new Set(legs.map(leg => leg.id)).size === legs.length;
}

function validResult(leg, plan) {
  return object(leg) && plan.has(leg.id) && MODES.has(leg.mode) && validSelection(leg.selection, plan.get(leg.id).surface)
    && (leg.exitCode === null || (Number.isSafeInteger(leg.exitCode) && leg.exitCode >= 0))
    && (leg.mode !== "not-run" || leg.exitCode === null);
}

function parseReceipt(bytes, checkout) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_RECEIPT_BYTES) {
    throw new Error("native receipt must contain bounded JSON bytes");
  }
  // Decode strictly so the verified bytes have exactly one UTF-8 interpretation.
  const receipt = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  const { repository, source, issuer, runId, planned, executed } = receipt ?? {};
  if (receipt?.schema !== NATIVE_RECEIPT_SCHEMA || !object(source) ||
      laneExecutionProblem({
        repository: checkout.repository, recipe: NATIVE_RECEIPT_RECIPE, head: checkout.head, headAtEnd: checkout.head,
        tree: checkout.tree, base: checkout.base, cleanAtStart: true, cleanAtEnd: true,
      }, { ...source, repository, recipe: receipt.recipe })) {
    throw new Error("native receipt differs from the clean committed repository, head, tree or base");
  }
  if (issuer?.provider !== "github" || !positiveInteger(issuer.id) || typeof issuer.login !== "string" || !LOGIN.test(issuer.login)
      || typeof runId !== "string" || !RUN_ID.test(runId)) {
    throw new Error("native receipt needs a valid GitHub issuer and run ID");
  }
  if (!validNativePlan(planned) || !Array.isArray(executed)) {
    throw new Error("native receipt needs a valid plan and results");
  }
  const plan = new Map(planned.map(leg => [leg.id, leg]));
  if (!executed.every(leg => validResult(leg, plan))
      || new Set(executed.map(leg => leg.id)).size !== executed.length) {
    throw new Error("native receipt has duplicate or unplanned run results");
  }
  return receipt;
}

function nativeCheckout(worktree, head) {
  if (typeof head !== "string" || !SHA.test(head)) throw new Error("native receipt needs an exact PR head");
  const repository = githubRepository(git(worktree, ["config", "--get", "remote.origin.url"]))?.toLowerCase();
  const tree = git(worktree, ["rev-parse", "--verify", `${head}^{tree}`]);
  const fetched = fetchedDefaultBranch((...args) => git(worktree, args));
  if (!repository || !SHA.test(tree) || !fetched || !SHA.test(fetched.oid)) {
    throw new Error("native receipt needs a GitHub checkout with a fetched default branch");
  }
  git(worktree, ["merge-base", "--is-ancestor", fetched.oid, head]);
  const common = git(worktree, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return { worktree, head, tree, repository, base: fetched.oid, directory: path.join(common, NATIVE_RECEIPT_DIRECTORY) };
}

function githubJson({ worktree }, args) {
  const result = spawnSync("gh", ["api", ...args, "--hostname", "github.com"], {
    cwd: worktree, encoding: "utf8", timeout: 10_000, maxBuffer: 4 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error("native receipt could not be verified with GitHub");
  return capturedJson(result.stdout);
}

function receiptStatuses(checkout, context = NATIVE_RECEIPT_CONTEXT) {
  // GitHub orders newest first. A later failure for these exact bytes withdraws credit.
  const pages = githubJson(checkout, ["--paginate", "--slurp",
    `repos/${checkout.repository}/commits/${checkout.head}/statuses?per_page=100`]);
  if (!Array.isArray(pages) || !pages.every(Array.isArray)) throw new Error("invalid GitHub status result for the native receipt");
  const entries = new Map();
  for (const status of pages.flat()) {
    const parts = /^sha256:([a-f0-9]{64})$/.exec(status?.description);
    if (status?.context === context && parts && !entries.has(parts[1])) entries.set(parts[1], status);
  }
  return entries;
}

function attestReceipt(checkout, bytes, { entries, issuers }) {
  const receipt = parseReceipt(bytes, checkout);
  verifyStatus(checkout, entries.get(hash(bytes)), receipt.issuer, issuers);
  return receipt;
}

function verifyStatus(checkout, status, issuer, issuers = new Map()) {
  if (status?.state !== "success") throw new Error("receipt digest lacks a matching successful GitHub status");
  if (!sameIssuer(status.creator, issuer)) throw new Error("receipt issuer differs from the GitHub status creator");
  verifyWriteAuthority(checkout, issuer, issuers);
}

function verifyWriteAuthority(checkout, issuer, issuers = new Map()) {
  const { id, login } = issuer;
  const actor = `${id}:${login.toLowerCase()}`;
  if (!issuers.has(actor)) {
    const permission = githubJson(checkout, [`repos/${checkout.repository}/collaborators/${login}/permission`]);
    issuers.set(actor, sameIssuer(permission?.user, issuer) && WRITE_PERMISSIONS.has(permission.permission));
  }
  if (!issuers.get(actor)) throw new Error("receipt issuer lacks repository write authority");
}

function receiptPath(directory, digest) {
  if (!DIGEST.test(digest)) throw new Error("invalid native receipt digest");
  return path.join(directory, `${digest}.json`);
}

function readReceiptBytes(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    const { size } = stat;
    if (!stat.isFile() || size <= 0 || size > MAX_RECEIPT_BYTES) throw new Error("invalid native receipt file");
    const bytes = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    if (offset !== size) throw new Error("native receipt changed while reading");
    return bytes.subarray(0, offset);
  } finally { closeSync(fd); }
}

/** The GitHub issuer and current repository identity are verified again whenever these bytes grant credit. */
export function verifiedNativeReceipts(worktree, head) {
  try {
    const checkout = nativeCheckout(worktree, head);
    if (!lstatSync(checkout.directory).isDirectory()) return [];
    const trust = { entries: receiptStatuses(checkout), issuers: new Map() };
    return [...trust.entries].flatMap(([digest, status]) => {
      if (status.state !== "success") return [];
      try {
        const bytes = readReceiptBytes(receiptPath(checkout.directory, digest));
        return hash(bytes) === digest ? [attestReceipt(checkout, bytes, trust)] : [];
      } catch { return []; }
    });
  } catch { return []; }
}

/** Accept exact attested bytes from any clone. Repeated imports recheck authority and keep the existing file. */
export function importNativeReceipt(worktree, head, bytes) {
  if (typeof bytes === "string") bytes = Buffer.from(bytes);
  const checkout = nativeCheckout(worktree, head);
  const trust = { entries: receiptStatuses(checkout), issuers: new Map() };
  const receipt = attestReceipt(checkout, bytes, trust);
  saveReceipt(checkout, bytes);
  return receipt;
}

function saveReceipt(checkout, bytes) {
  mkdirSync(checkout.directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(checkout.directory).isDirectory()) throw new Error("native receipt directory is not a directory");
  const file = receiptPath(checkout.directory, hash(bytes));
  const temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
  try {
    try { linkSync(temp, file); }
    catch (error) {
      if (error.code !== "EEXIST" || !readReceiptBytes(file).equals(bytes)) throw error;
    }
  } finally { rmSync(temp, { force: true }); }
}

function workflowIdentity(checkout, declared) {
  const { repository, head, tree, base } = checkout;
  return { repository, head, tree, base, path: declared.source.path, sha256: declared.source.sha256,
    lanes: declared.lanes.map(({ name, command }) => [name, hash(command)]) };
}

/** Publish only a complete set of passing machine outcomes for the committed workflow and its exact base. */
export function publishWorkflowReceipt(worktree, head, declared, outcomes) {
  if (!declared?.lanes.length) throw new Error("a declared workflow with CI lanes is required");
  const checkout = nativeCheckout(worktree, head);
  const identity = workflowIdentity(checkout, declared);
  const expected = new Map(identity.lanes);
  const passed = new Set();
  for (const result of outcomes) {
    const source = result.laneSource;
    if (result.commit !== head || result.repository !== checkout.repository || result.passed !== true ||
        result.provenance?.remote !== "true" || provenanceProblem(result.provenance, { repository: checkout.repository, commit: head }) ||
        result.provenance.gitTree !== checkout.tree || source?.kind !== "github-workflow" ||
        source.commit !== head || source.base !== identity.base || source.path !== identity.path || source.sha256 !== identity.sha256) {
      throw new Error("cloud workflow outcome differs from the required repository, head, tree, base or workflow");
    }
    for (const lane of result.lanes) {
      if (lane.passed !== true || lane.exitCode !== 0 || typeof lane.command !== "string" ||
          expected.get(lane.name) !== hash(lane.command) || passed.has(lane.name)) {
        throw new Error("cloud workflow outcome has a failed, unexpected or duplicate lane");
      }
      passed.add(lane.name);
    }
  }
  if (passed.size !== expected.size) throw new Error("cloud workflow outcome is missing required lanes");
  const user = githubJson(checkout, ["user"]);
  if (user?.type !== "User" || !positiveInteger(user.id) || typeof user.login !== "string" || !LOGIN.test(user.login)) {
    throw new Error("workflow receipt requires an authenticated GitHub user");
  }
  const issuer = { provider: "github", id: user.id, login: user.login };
  verifyWriteAuthority(checkout, issuer);
  const bytes = Buffer.from(JSON.stringify({ schema: WORKFLOW_RECEIPT_SCHEMA, ...identity, issuer }));
  const digest = hash(bytes);
  const prior = receiptStatuses(checkout, WORKFLOW_RECEIPT_CONTEXT).get(digest);
  const status = prior?.state === "success" ? prior : githubJson(checkout, [
    "--method", "POST", `repos/${checkout.repository}/statuses/${head}`,
    "-f", "state=success", "-f", `context=${WORKFLOW_RECEIPT_CONTEXT}`, "-f", `description=sha256:${digest}`,
  ]);
  if (status?.context !== WORKFLOW_RECEIPT_CONTEXT || status.description !== `sha256:${digest}`) {
    throw new Error("GitHub returned a different workflow receipt status");
  }
  verifyStatus(checkout, status, issuer);
  saveReceipt(checkout, bytes);
  return { head, digest, statusId: status.id, issuer: issuer.login, lanes: passed.size };
}

/** Credit only an authenticated full-workflow receipt for the same committed default-branch base. */
export function workflowReceiptPasses(worktree, head, declared) {
  try {
    const checkout = nativeCheckout(worktree, head);
    if (!lstatSync(checkout.directory).isDirectory()) return false;
    const identity = workflowIdentity(checkout, declared);
    for (const [digest, status] of receiptStatuses(checkout, WORKFLOW_RECEIPT_CONTEXT)) {
      if (status.state !== "success") continue;
      try {
        const bytes = readReceiptBytes(receiptPath(checkout.directory, digest));
        const { schema, issuer, ...source } = JSON.parse(bytes.toString("utf8"));
        if (schema !== WORKFLOW_RECEIPT_SCHEMA || hash(bytes) !== digest || hash(JSON.stringify(source)) !== hash(JSON.stringify(identity)) ||
            issuer?.provider !== "github" || !positiveInteger(issuer.id) || typeof issuer.login !== "string" || !LOGIN.test(issuer.login)) continue;
        verifyStatus(checkout, status, issuer);
        return true;
      } catch { /* A failed or unavailable attestation leaves the lanes owed. */ }
    }
  } catch { /* Checkouts without validated workflow evidence still use their ordinary lane records. */ }
  return false;
}

/** Return legs that actually executed the attested planned selection and exited successfully. */
export function verifiedExecutedLegs(receipt) {
  const results = new Map(receipt.executed.map(leg => [leg.id, leg]));
  return receipt.planned.flatMap(leg => {
    const result = results.get(leg.id);
    return result && !laneExecutionProblem({ selection: leg.selection }, result, { requirePass: true })
      ? [{ ...leg, result }] : [];
  });
}

/** Unsharded, successfully executed Desktop E2E spec selections attested for this exact head. */
export function nativeDesktopSpecRuns(worktree, head) {
  return new Set(verifiedNativeReceipts(worktree, head).flatMap(receipt => verifiedExecutedLegs(receipt)
    .filter(({ surface, selection }) => surface === "desktop" && selection.mode !== "full" && selection.shard === null)
    .flatMap(({ selection }) => selection.specs)));
}

function coversCompleteLegs(planned, passed) {
  if (!planned.length || !planned.every(leg => passed.has(leg.id) && leg.selection.mode === "full")) return false;
  const shards = planned.map(leg => leg.selection.shard);
  if (shards.every(shard => shard === null)) return true;
  const total = shards[0]?.total;
  return total === shards.length && shards.every(shard => shard?.total === total)
    && new Set(shards.map(shard => shard.index)).size === total;
}

/** Match package and suite ownership, then require complete executed shard coverage. */
export function nativeReceiptCoversPackage(receipt, { packageName, script, sublanes = [] }) {
  const passed = new Set(verifiedExecutedLegs(receipt).map(leg => leg.id));
  const own = receipt.planned.filter(leg => leg.surface === "package" && leg.packages.includes(packageName));
  const covers = suite => coversCompleteLegs(own.filter(leg => leg.script === suite), passed);
  return covers(script) || (sublanes.length > 0 && sublanes.every(covers));
}
