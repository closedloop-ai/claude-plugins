import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cloudFailureDetail } from "../../../lib/vibe/scripts/cloud-validation-log.mjs";
import { shippedFiles } from "../../../shared/ship-plugins.mjs";

const PLUGIN = fileURLToPath(new URL("../../..", import.meta.url));
const CHECK = "skills/fleet-orchestrator/scripts/exact-tree-check.mjs";
const BUNDLE = "skills/vibe/scripts/dist/main-sync.mjs";
const COMMAND = [process.execPath, "-e", "console.log('ran')"];
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** Only the files the fleet ships for the check, plus a symlink to that plugin folder. */
function shipment(t) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "vibe-exact-tree-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const file of shippedFiles([CHECK])) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    copyFileSync(path.join(PLUGIN, file.slice("plugins/vibe/".length)), path.join(root, file));
  }
  mkdirSync(path.join(root, "linked"));
  symlinkSync(path.join(root, "plugins", "vibe"), path.join(root, "linked", "vibe"));
  return { root, folders: [path.join(root, "plugins", "vibe"), path.join(root, "linked", "vibe")] };
}

const node = (args, cwd) => {
  const env = { ...process.env, HOME: cwd, CODEX_THREAD_ID: "", CLAUDE_CODE_SESSION_ID: "" };
  const { status, stdout, stderr } = spawnSync(process.execPath, args, { cwd, env, encoding: "utf8", input: "" });
  return { status, stdout, stderr };
};

test("the check's shipment carries one main-sync bundle", () => {
  const bundles = shippedFiles([CHECK]).filter((file) => path.basename(file).startsWith("main-sync"));
  assert.deepEqual(bundles, [`plugins/vibe/${BUNDLE}`]);
});

test("importing the main-sync bundle runs no command, also through a symlinked plugin folder", (t) => {
  const { root, folders } = shipment(t);
  for (const folder of folders) {
    // The importer is started with the check's own arguments, which a command in the bundle would read.
    const importer = path.join(root, "import.mjs");
    writeFileSync(importer, `await import(${JSON.stringify(pathToFileURL(path.join(folder, BUNDLE)).href)});\n`);
    assert.deepEqual(node([importer, "main-sync", "--request", "missing.json"], root), { status: 0, stdout: "", stderr: "" }, folder);
  }
});

test("the check prints only its own refusal or report line, also through a symlinked plugin folder", (t) => {
  const { root, folders } = shipment(t);
  const proof = path.join(root, "proof");
  const git = (...args) => execFileSync("git", ["-C", proof, "-c", "user.email=t", "-c", "user.name=t", ...args], { encoding: "utf8" }).trim();
  mkdirSync(proof);
  git("init", "--quiet", "--initial-branch=main");
  writeFileSync(path.join(proof, "a.txt"), "a\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "proof");
  const [head, tree] = [git("rev-parse", "HEAD"), git("rev-parse", "HEAD^{tree}")];
  const request = (changes = {}, argv = COMMAND) => Buffer.from(JSON.stringify({ mainSha: head, e2eLimitations: [], leadProvider: { state: "none" },
    witness: { operation: "main-sync-validate", transactionId: "11111111-1111-4111-8111-111111111111", headSha: head, treeSha: tree,
      inputSha256: "0".repeat(64), recipeSha256: "0".repeat(64), ...changes },
    commands: [{ argv, timeoutMs: 60_000 }] })).toString("base64");
  const refused = (stderr) => ({ status: 1, stdout: "", stderr: `exact-tree-check: ${stderr}\n` });
  for (const folder of folders) {
    const run = (...args) => node([path.join(folder, CHECK), ...args], proof);
    assert.deepEqual(run(), refused("usage: exact-tree-check.mjs request --worktree <dir> --witness <json> | main-sync (--request <file> | --request-base64 <text>)"));
    const other = "f".repeat(40);
    assert.deepEqual(run("main-sync", "--request-base64", request({ headSha: other })),
      refused(`The proof worktree is at another head (${head}) than the witness (${other})`));
    assert.deepEqual(run("main-sync", "--request-base64", request({ treeSha: other })),
      refused(`The proof worktree has another tree (${tree}) than the witness (${other})`));
    assert.deepEqual(run("main-sync", "--request-base64", request()),
      refused("The proof worktree does not reproduce the witness's validation inputs. For an older receipt, capture inputs again with main-sync-inputs"));
    const inputSha256 = sha256(`100644\0${git("rev-parse", "HEAD:a.txt")}\0a.txt\0`);
    const { status, stdout, stderr } = run("main-sync", "--request-base64", request({ inputSha256 }));
    assert.deepEqual({ status, stderr }, { status: 0, stderr: "" });
    assert.match(stdout, /^EXACT-TREE-REPORT \{[^\n]+\}\n$/);
    const { host, witness, validation: { checkedAt, commands: [command], ...validation } } = JSON.parse(stdout.slice("EXACT-TREE-REPORT ".length));
    assert.deepEqual([host, witness.inputSha256, Number.isNaN(Date.parse(checkedAt))], [hostname(), inputSha256, false]);
    assert.deepEqual(validation, { headSha: head, treeSha: tree, inputSha256, e2eLimitations: [] });
    assert.deepEqual(command, { argv: COMMAND, timeoutMs: 60_000, exitCode: 0, log: "remote-0.log", sha256: sha256("ran\n"), logText: "ran\n" });
  }
  const failing = [process.execPath, "-e", "console.log('story one'); console.error('2 stories differ'); process.exit(3)", "x".repeat(300)];
  const failed = node([path.join(folders[0], CHECK), "main-sync-artifact", "--request-base64",
    request({ inputSha256: sha256(`100644\0${git("rev-parse", "HEAD:a.txt")}\0a.txt\0`) }, failing)], proof);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /^exact-tree-check: main-sync check failed with exit 3: [^\n]+\. Last output: [^\n]*2 stories differ[^\n]*\n$/);
  assert.match(cloudFailureDetail(failed.stderr), /2 stories differ$/, "a long command never pushes the output out of the cloud report");
});
