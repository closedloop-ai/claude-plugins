import { execFileSync } from "node:child_process";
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
/** Put only verified baseline history and its pointer on the designated results ref. */
export function publishNightlyStore(checkout: string, branch: string): string {
  const git = (...args: string[]) => execFileSync("git", ["-C", checkout, ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9/._-]+$/.test(branch) || branch === "main" || branch === "master" ||
      git("check-ref-format", "--branch", branch) !== branch || git("branch", "--show-current") !== branch ||
      realpathSync(git("rev-parse", "--show-toplevel")) !== realpathSync(checkout)) {
    throw new Error("eval-store-results-branch-invalid");
  }
  if (git("diff", "--cached", "--name-only")) throw new Error("eval-store-results-index-dirty");
  const files = [...checkedBaselineFiles(checkout).keys()];
  git("add", "--", ...files);
  const staged = git("diff", "--cached", "--name-only");
  if (staged) {
    if (staged.split("\n").some((file) => !files.includes(file))) {
      throw new Error("eval-store-results-index-dirty");
    }
    git("commit", "-m", "chore(vibe): publish nightly baseline");
  }
  git("push", "origin", `HEAD:refs/heads/${branch}`);
  return git("rev-parse", "HEAD");
}
