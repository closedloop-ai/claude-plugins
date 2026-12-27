import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CODEX_HOST_STARTED } from "./cloud-validation-log.mjs";

/** Allocate only after a write/delete probe and a free-space check. */
export function selectCodexCheckoutScratch(load, cwd = process.cwd(), env = process.env) {
  const fs = load("node:fs");
  const path = load("node:path");
  const { execFileSync, spawnSync } = load("node:child_process");
  const git = (...args) => execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
  });
  const worktree = fs.realpathSync(cwd);
  const gitDir = fs.realpathSync(git("rev-parse", "--absolute-git-dir").trim());
  const prefix = "vibe-validation-checkout-";
  const excluded = path.join(worktree, "node_modules");
  const objectBytes = [...git("count-objects", "-v").matchAll(/^size(?:-pack)?: (\d+)$/gm)]
    .reduce((bytes, match) => bytes + BigInt(match[1]) * 1024n, 0n);
  const checkoutBytes = git("ls-tree", "-rlz", "HEAD").split("\0").reduce((bytes, line) => {
    const size = /^\d+ blob [a-f0-9]+\s+(\d+)\t/.exec(line)?.[1];
    return size ? bytes + BigInt(size) : bytes;
  }, 0n);
  const needed = objectBytes + checkoutBytes + 16n * 1024n * 1024n;
  const candidates = [
    [".git", gitDir], ["HOME", env.HOME], ["TMPDIR", env.TMPDIR],
    ["/tmp", "/tmp"], ["/var/tmp", "/var/tmp"], ["/dev/shm", "/dev/shm"],
    ["workspace parent", path.dirname(worktree)], ["ignored checkout folder", excluded],
  ];
  const under = (file, root) => file === root || file.startsWith(root + path.sep);
  const ignored = directory => {
    const candidate = path.relative(worktree, path.join(directory, prefix + "probe"));
    const result = spawnSync("git", ["-C", cwd, "check-ignore", "-q", "--", candidate], { encoding: "utf8" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(result.stderr.trim() || "Git does not ignore the scratch path");
  };
  const failures = [];
  for (const [label, directory] of candidates) {
    let createdRoot = false;
    try {
      if (!directory) throw new Error("not set");
      if (!path.isAbsolute(directory)) throw new Error("path is not absolute");
      if (label === "ignored checkout folder" && !fs.existsSync(directory)) {
        ignored(directory);
        fs.mkdirSync(directory, { mode: 0o700 });
        createdRoot = true;
      }
      const root = fs.realpathSync(directory);
      if (label === "ignored checkout folder" && root !== excluded) throw new Error("ignored checkout folder resolves through a symlink");
      if (under(root, worktree) && !under(root, gitDir)) {
        if (!under(root, excluded)) throw new Error("path is inside the assigned checkout's test search tree");
        ignored(root);
      }
      const target = path.join(root, prefix);
      const probe = fs.mkdtempSync(target);
      const sample = path.join(probe, "write-probe");
      let problem;
      try {
        fs.writeFileSync(sample, "vibe", { flag: "wx", mode: 0o600 });
      } catch (error) { problem = error; }
      try {
        if (fs.existsSync(sample)) fs.unlinkSync(sample);
        fs.rmdirSync(probe);
      } catch (error) { problem ??= error; }
      if (problem) throw problem;
      const capacity = fs.statfsSync(root, { bigint: true });
      const available = capacity.bavail * capacity.bsize;
      if (available < needed) throw new Error(`ENOSPC: ${available} bytes available, ${needed} required`);
      return fs.mkdtempSync(target);
    } catch (error) {
      failures.push({ label, path: directory ?? null, error: error.message });
      if (createdRoot) {
        try { fs.rmdirSync(directory); } catch { /* Preserve the attempted path's exact error. */ }
      }
    }
  }
  throw new Error(`CLOUD_HOST_SETUP_UNAVAILABLE: no writable scratch folder: ${JSON.stringify(failures)}`);
}

/** Run the committed tool without asking the agent to transcribe the plan or any lane result. */
function runCodexHost({ repository, branch, plan, spec, runner }, staging) {
  const tooling = path.dirname(fileURLToPath(import.meta.url));
  const execute = (program, args, cwd, env = process.env, capture = false) => {
    const result = spawnSync(program, args, { cwd, env, encoding: "utf8", stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"] });
    if (result.status !== 0) throw new Error(`${program} ${args[0]} failed (${result.error?.message ?? result.signal ?? result.status})`);
    return capture ? result.stdout.trim() : null;
  };
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch) ||
      !/^[a-f0-9]{40}$/.test(plan.commit) || !/^[a-f0-9]{40}$/.test(plan.tree) || plan.commit !== spec.commit ||
      plan.tree !== spec.tree || repository !== spec.repository || plan.provider !== "codex" || spec.provider !== "codex") {
    throw new Error("the Codex host needs the exact validation repository, commit and tree");
  }
  const cwd = process.cwd();
  const assigned = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" });
  const source = assigned.status === 0 ? assigned.stdout.trim() : "/workspace/" + repository.split("/").at(-1);
  const scratch = selectCodexCheckoutScratch(createRequire(import.meta.url), source);
  // The non-root lane actor must be able to reach its own nested checkout.
  chmodSync(scratch, 0o711);
  const checkout = path.join(scratch, "checkout");
  execute("git", ["clone", "--quiet", "--no-hardlinks", "--no-checkout", source, checkout], source);
  execute("git", ["remote", "set-url", "origin", `https://github.com/${repository}.git`], checkout);
  execute("git", ["fetch", "origin", `refs/heads/${branch}`], checkout);
  execute("git", ["checkout", "--detach", plan.commit], checkout);
  if (execute("git", ["rev-parse", "HEAD"], checkout, process.env, true) !== plan.commit ||
      execute("git", ["rev-parse", "HEAD^{tree}"], checkout, process.env, true) !== plan.tree) {
    throw new Error("cloud checkout differs from the validation commit or tree");
  }
  const gitDir = execute("git", ["rev-parse", "--absolute-git-dir"], checkout, process.env, true);
  const env = { ...process.env, NODE_USE_ENV_PROXY: "1", TMPDIR: gitDir };
  const host = runner ? path.resolve(staging, runner.entry) : path.join(tooling, "cloud-validation-host.mjs");
  const input = host + ".input.json";
  // Preserve the existing batch runner's argv contract inside the verified host.
  const lanes = plan.lanes.map(({ batchPlan, ...lane }) => batchPlan
    ? { ...lane, command: lane.command + " " + deflateRawSync(JSON.stringify(batchPlan)).toString("base64url") }
    : lane);
  const contents = JSON.stringify({ ...plan, lanes });
  if (runner?.planFile === false) execute(process.execPath, [host, contents], checkout, env);
  else {
    writeFileSync(input, contents, { flag: "wx", mode: 0o600 });
    execute(process.execPath, [host, "--plan", input], checkout, env);
  }
  const phases = plan.batches ? [...plan.batches.map((_, index) => `lanes-${index}`), "report"] : ["lanes"];
  for (const phase of phases) execute(process.execPath, [host, phase], checkout, env);
  const marker = "CLOUD_HOST_LANES ";
  const pointer = readFileSync(host + ".out", "utf8").split("\n").find(line => line.startsWith(marker));
  if (!pointer) throw new Error("the cloud host left no lane directory");
  execute(process.execPath, [path.join(tooling, "cloud-outcome-writer.mjs"),
    Buffer.from(JSON.stringify(spec)).toString("base64url"), JSON.parse(pointer.slice(marker.length)).directory], checkout, env);
}

/** Verify the exact readable bytes before allowing the command to act on them. */
export function readCodexHostRequest(file, expected) {
  const bytes = readFileSync(file);
  if (!/^[a-f0-9]{64}$/.test(expected ?? "") || createHash("sha256").update(bytes).digest("hex") !== expected)
    throw new Error("Codex host request JSON SHA-256 differs");
  return JSON.parse(bytes.toString("utf8"));
}

function isEntryPoint() {
  try { return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); }
  catch { return false; }
}
if (isEntryPoint()) {
  try {
    if (process.argv.length !== 5 || process.argv[2] !== "--request") throw new Error("expected --request, a JSON file and its SHA-256");
    const input = readCodexHostRequest(process.argv[3], process.argv[4]);
    process.stderr.write(`${CODEX_HOST_STARTED} ${input.spec.key}\n`);
    runCodexHost(input, path.dirname(path.resolve(process.argv[3])));
  } catch (error) {
    process.stderr.write(`CLOUD_HOST_SETUP_UNAVAILABLE: ${error.message}\n`);
    process.exitCode = 1;
  }
}
