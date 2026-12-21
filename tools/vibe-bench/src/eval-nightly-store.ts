import { execFileSync, spawnSync } from "node:child_process";
import { linkSync, lstatSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EVAL_BASELINE_INDEX_FILE, evalBaselineFileName, resolveEvalBaselineHistory,
  resolveLastGreenEvalBaseline, verifyEvalBaseline } from "./eval-baseline.ts";
import type { EvalBaselineArtifact } from "./eval-baseline.ts";

const BASELINE_FILE = /^eval-t2-\d+\.\d+\.\d+-[a-f0-9]{12}-[a-f0-9]{12}\.json$/;

function regularFile(path: string): boolean {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error("eval-store-file-invalid");
  return stat !== undefined;
}

function checkedBaselineFiles(legacy: string): Map<string, Buffer> {
  const names = readdirSync(legacy).filter((name) => BASELINE_FILE.test(name)).sort();
  const files = new Map(names.map((name) => {
    const path = join(legacy, name);
    regularFile(path);
    const bytes = readFileSync(path);
    const artifact = JSON.parse(bytes.toString("utf8")) as EvalBaselineArtifact;
    verifyEvalBaseline(artifact);
    if (evalBaselineFileName(artifact) !== name) throw new Error("eval-store-baseline-name-mismatch");
    return [name, bytes] as const;
  }));
  const pointer = join(legacy, EVAL_BASELINE_INDEX_FILE);
  regularFile(pointer);
  const pointerBytes = readFileSync(pointer);
  const referenced = [...resolveEvalBaselineHistory(legacy), resolveLastGreenEvalBaseline(legacy)];
  if (referenced.some((artifact) => artifact && !files.has(evalBaselineFileName(artifact))) ||
      !readFileSync(pointer).equals(pointerBytes)) {
    throw new Error("eval-store-baseline-missing");
  }
  files.set(EVAL_BASELINE_INDEX_FILE, pointerBytes);
  return files;
}

/** Seed a durable checkout with the verified accepted history, installing the pointer last. */
export function stageNightlyStoreMigration(legacy: string, destination: string): string[] {
  if (!lstatSync(legacy).isDirectory() || !lstatSync(destination).isDirectory()) {
    throw new Error("eval-store-directory-invalid");
  }
  const files = checkedBaselineFiles(legacy);
  for (const [name, bytes] of files) {
    const path = join(destination, name);
    if (regularFile(path) && !readFileSync(path).equals(bytes)) {
      throw new Error("eval-store-migration-conflict");
    }
  }
  for (const [name, bytes] of files) {
    const path = join(destination, name);
    if (regularFile(path)) {
      if (!readFileSync(path).equals(bytes)) throw new Error("eval-store-migration-conflict");
      continue;
    }
    if (name === EVAL_BASELINE_INDEX_FILE) {
      // Link the complete pointer atomically without replacing a concurrent writer's pointer.
      const staged = `${path}.${process.pid}.tmp`;
      writeFileSync(staged, bytes, { flag: "wx", mode: 0o600 });
      try { linkSync(staged, path); }
      finally { unlinkSync(staged); }
    } else writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
  }
  return [...files.keys()];
}

/** Refuse commits that touch unverified paths, including paths later deleted. */
function verifyOutgoingHistory(git: (...args: string[]) => string, head: string,
  remote: string | undefined, files: ReadonlySet<string>): void {
  if (remote) {
    try { git("merge-base", "--is-ancestor", remote, head); }
    catch { throw new Error("eval-store-results-history-diverged"); }
  }
  const paths = git("log", "--format=", "--name-only", "-z", "-m", "--root", "--no-renames",
    remote ? `${remote}..${head}` : head, "--");
  if (paths.split("\0").some((file) => file && !files.has(file))) {
    throw new Error("eval-store-results-history-invalid");
  }
}

/** Put only verified baseline history and its pointer on the designated results ref. */
export function publishNightlyStore(checkout: string, branch: string): string {
  const gitArgs = ["-C", checkout, "--no-replace-objects"];
  const git = (...args: string[]) => execFileSync("git", [...gitArgs, ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).replace(/\r?\n$/, "");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9/._-]+$/.test(branch) || branch === "main" || branch === "master" ||
      git("check-ref-format", "--branch", branch) !== branch || git("branch", "--show-current") !== branch ||
      realpathSync(git("rev-parse", "--show-toplevel")) !== realpathSync(checkout)) {
    throw new Error("eval-store-results-branch-invalid");
  }
  if (git("diff", "--cached", "--name-only")) throw new Error("eval-store-results-index-dirty");
  const files = new Set(checkedBaselineFiles(checkout).keys());
  const ref = `refs/heads/${branch}`;
  const pushUrl = git("remote", "get-url", "--push", "--all", "origin");
  if (!pushUrl || pushUrl.includes("\n")) throw new Error("eval-store-results-remote-invalid");
  const advertised = () => {
    let response: string;
    try { response = git("ls-remote", "--refs", "--", pushUrl, ref); }
    catch { throw new Error("eval-store-results-remote-unavailable"); }
    if (!response) return undefined;
    const [sha] = response.split("\t");
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha ?? "") || response !== `${sha}\t${ref}`) {
      throw new Error("eval-store-results-remote-invalid");
    }
    return sha;
  };
  const remote = advertised();
  const current = spawnSync("git", [...gitArgs, "rev-parse", "--verify", "--quiet", "HEAD"],
    { encoding: "utf8" });
  if (current.status !== 0 && current.status !== 1) throw new Error("eval-store-results-head-invalid");
  if (remote) {
    if (current.status !== 0) throw new Error("eval-store-results-history-diverged");
    try {
      git("fetch", "--no-tags", "--no-write-fetch-head", "--", pushUrl, ref);
    } catch { throw new Error("eval-store-results-remote-unavailable"); }
  }
  const before = current.stdout.trim();
  if (before) verifyOutgoingHistory(git, before, remote, files);
  git("add", "--", ...files);
  const staged = git("diff", "--cached", "--name-only", "-z").split("\0").filter(Boolean);
  if (staged.length) {
    if (staged.some((file) => !files.has(file))) {
      throw new Error("eval-store-results-index-dirty");
    }
    git("commit", "-m", "chore(vibe): publish nightly baseline");
  }
  const head = git("rev-parse", "HEAD");
  if (head !== before) verifyOutgoingHistory(git, head, remote, files);
  if (advertised() !== remote) throw new Error("eval-store-results-remote-changed");
  git("push", "origin", `${head}:${ref}`);
  return head;
}
