// Where a vibe session keeps its local technical plans and its decision table,
// and the check that none was ever committed. Without a provider recipe they
// live in the repository's git common dir (`<git common dir>/vibe/<slug>/plans/`
// and `.../decision-tables/`), outside the working tree, so no commit, diff or
// push can carry them and removing the session worktree keeps them. A provider recipe for the repository
// (`recipes.artifactRoot`, a dot folder the repository ignores) keeps them in
// that folder of the worktree instead, under `vibe-plans/` and
// `decision-tables/`; every publisher then refuses a commit that holds one.
//
// Usage:
//   local-plans.mjs --worktree <path>                                   the committed-plan check
//   local-plans.mjs paths --worktree <path> [--request-id <id>]         the session's paths, as JSON
//   local-plans.mjs write --worktree <path> --kind decision-table|plan [--request-id <id>] --from <file>
//                                                                       store the session's own table or plan there
//   local-plans.mjs append --worktree <path> --from <file>                append a section to the session's change log
// The check prints {"ok","committedLocalPlans"} and exits 1 when a plan is committed. `paths` prints
// {"ok","root","plans","plan","decisionTable","inWorktree"}: `plan` is `<plans>/<request-id>.md` (only with
// --request-id) and `decisionTable` is `<decision tables>/<session slug>.md`.

import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { localPlanArguments } from "../../../lib/vibe/scripts/local-plan-arguments.mjs";
import { readGitInventory } from "../../../lib/vibe/scripts/git-inventory.mjs";
import { vibeCore } from "../../../shared/vibe-core.mjs";
import { isEntryPoint } from "../../../shared/plugin-roots.mjs";

const { absoluteGitDir, git, readSessionRecord, readSessionRecordFile } = await vibeCore("lib/vibe/scripts/session-record.mjs");
const { harnessActor } = await vibeCore("lib/vibe/scripts/harness-identity.mjs");
const { launcherWorker } = await vibeCore("lib/vibe/scripts/worker-scope.mjs");
const { sessionBinding, scriptExitCode } = await vibeCore("lib/vibe/scripts/provider.mjs");
const { decisionTableRows, knownLocalPlanPrefixes, localPlanPaths, localPlanPrefix, sessionChangeLog } = await vibeCore("lib/vibe/scripts/session-artifact-paths.mjs");
export { decisionTableRows, knownLocalPlanPrefixes, localPlanPaths, localPlanPrefix, sessionChangeLog };

/** The session at `worktree`'s in-worktree plan folder (localPlanPrefix of its binding), or null. */
export function sessionLocalPlanPrefix(worktree) {
  return localPlanPrefix(sessionBinding(worktree));
}

/** Whether the session record or writer ledger in `gitDir` names `conversation` as one of that session's own. */
function sessionNames(gitDir, conversation) {
  const read = (name) => { try { return readSessionRecordFile(path.join(gitDir, name)); } catch { return null; } };
  const record = read("vibe-session.json");
  const listed = [record?.codexSessions?.orchestrators, record?.codexSessions?.subagents, record?.claudeSessions?.orchestrators];
  return [record?.pluginVersion?.conversation, read("vibe-writer.json")?.workerId, ...listed.flat().map((entry) => entry?.id)].includes(conversation);
}

/**
 * Whether `conversation` is recorded as another session's and not as one of `worktree`'s own. The launcher's record
 * names the worktree a worker was started in; a checkout there, with no session, leaves the conversation unrecorded.
 */
function belongsToAnotherSession(worktree, conversation) {
  if (sessionNames(absoluteGitDir(worktree), conversation)) return false;
  if (launcherWorker(conversation)) {
    try {
      const launched = JSON.parse(readFileSync(path.join(os.homedir(), ".vibe-hook-scope", "workers", `${conversation}.json`), "utf8")).worktree;
      if (realpathSync(launched) === realpathSync(worktree)) return false;
      if (readSessionRecord(launched)) return true;
    } catch { return true; }
  }
  const common = git(worktree, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const linked = path.join(common, "worktrees");
  const gitDirs = existsSync(linked) ? readdirSync(linked).map((name) => path.join(linked, name)) : [];
  return [common, ...gitDirs].some((gitDir) => sessionNames(gitDir, conversation));
}

/**
 * Write the session's own decision table or one of its own local plans at exactly the path `localPlanPaths` reports,
 * creating its private folders. Any other kind, a bad request id, a linked folder or a non-file at the path is refused,
 * so a writer whose harness guards the git directory can still keep its own records there (AC-3).
 */
export function writeLocalPlanFile(worktree, { kind, requestId = null, content }) {
  if (kind !== "decision-table" && kind !== "plan") throw new Error("--kind must be decision-table or plan.");
  if (kind === "plan" && !requestId) throw new Error("a plan needs --request-id.");
  const paths = localPlanPaths(worktree, { requestId: kind === "plan" ? requestId : null });
  const target = kind === "plan" ? paths.plan : paths.decisionTable;
  const folder = path.dirname(target);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (realpathSync(folder) !== folder) throw new Error(`${folder} is reached through a link.`);
  try {
    const stat = lstatSync(target);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${target} is not a regular file.`);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const temp = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, content, { flag: "wx", mode: 0o600 });
    renameSync(temp, target);
  } finally { rmSync(temp, { force: true }); }
  return target;
}

/** Append `content` as a section headed by the session's slug to the change log the gates read; no session is refused. */
export function appendChangeLog(worktree, { content }) {
  const record = readSessionRecord(worktree);
  if (!record) throw new Error(`${worktree} has no vibe session.`);
  const { file } = sessionChangeLog(worktree);
  let existing = "";
  try {
    if (!lstatSync(file).isFile()) throw new Error(`${file} is not a regular file.`);
    existing = readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const gap = existing && (existing.endsWith("\n") ? "\n" : "\n\n");
  const slug = record.slug ?? path.basename(path.resolve(worktree));
  appendFileSync(file, `${gap}## ${slug} ${new Date().toISOString()}\n\n${content.trimEnd()}\n`, { mode: 0o600 });
  return file;
}

/** Whether `filePath` (repo-relative) is in the in-worktree plan folder `prefix`; never with no such folder. */
export function isLocalPlanPath(filePath, prefix) {
  return Boolean(prefix) && (filePath === prefix.slice(0, -1) || filePath.startsWith(prefix));
}

/** Plans already present in HEAD under `prefix`, which must block any further publication; none without one. */
export function committedLocalPlans(worktreeOrRunGit, prefix) {
  if (!prefix) return [];
  const worktree = typeof worktreeOrRunGit === "string" ? worktreeOrRunGit : ".";
  const options = typeof worktreeOrRunGit === "function" ? { run: (_git, args) => worktreeOrRunGit(args.slice(2)) } : undefined;
  return readGitInventory(worktree, ["ls-tree", "-r", "-z", "--name-only", "HEAD", "--", prefix.slice(0, -1)], options)
    .split("\0").filter((file) => file && isLocalPlanPath(file, prefix));
}

if (isEntryPoint(import.meta.url)) {
  try {
    const { values, positionals, tokens } = localPlanArguments(process.argv.slice(2));
    if (!values.worktree) throw new Error("--worktree is required.");
    if (positionals[0] === "write" || positionals[0] === "append") {
      const worktreeOptions = tokens.filter((token) => token.kind === "option" && token.name === "worktree");
      if (worktreeOptions.length !== 1 || realpathSync(values.worktree) !== realpathSync(git(process.cwd(), ["rev-parse", "--show-toplevel"]))) {
        throw new Error(`local-plans.mjs ${positionals[0]} must name this session's own worktree.`);
      }
      const conversation = harnessActor()?.id;
      if (conversation && belongsToAnotherSession(values.worktree, conversation)) {
        throw new Error(`conversation ${conversation} belongs to another session; local-plans.mjs ${positionals[0]} is for this session's own.`);
      }
      if (!values.from) throw new Error("--from <file> is required.");
      const content = readFileSync(values.from, "utf8");
      const written = positionals[0] === "append" ? appendChangeLog(values.worktree, { content })
        : writeLocalPlanFile(values.worktree, { kind: values.kind, requestId: values["request-id"] ?? null, content });
      process.stdout.write(`${JSON.stringify({ ok: true, written })}\n`);
    } else if (positionals[0] === "paths") {
      process.stdout.write(`${JSON.stringify({ ok: true, ...localPlanPaths(values.worktree, { requestId: values["request-id"] ?? null }) })}\n`);
    } else {
      const plans = knownLocalPlanPrefixes(sessionBinding(values.worktree))
        .flatMap((prefix) => committedLocalPlans(values.worktree, prefix));
      process.stdout.write(`${JSON.stringify({ ok: plans.length === 0, committedLocalPlans: plans })}\n`);
      process.exitCode = plans.length ? 1 : 0;
    }
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: error.message })}\n`);
    process.exitCode = scriptExitCode(error, 1);
  }
}
