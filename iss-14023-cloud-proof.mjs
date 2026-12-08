import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

async function cleanupProof() {
  const path = mkdtempSync(join(tmpdir(), "vibe-cleanup-proof-"));
  const test = "plugins/vibe/evals/codex/test_run.py::test_active_process_cleanup_stops_nested_model_group";
  const child = spawn("uv", ["run", "pytest", "-q", "--basetemp", path, test], { stdio: "inherit" });
  const exit = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  const code = await exit;
  const directory = readdirSync(path).find((name) => /^test_active_process_cleanup_st\d+$/.test(name));
  const pid = directory ? readFileSync(join(path, directory, "grandchild.pid"), "utf8").trim() : "";
  if (!/^[1-9][0-9]*$/.test(pid)) throw new Error("Invalid process identifier in the test marker");
  await wait(50);
  let status = "";
  try { status = readFileSync(`/proc/${pid}/status`, "utf8"); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  const state = status.match(/^State:\s+(.*)$/m)?.[1] ?? "gone";
  const parent = status.match(/^PPid:\s+(\d+)$/m)?.[1] ?? "none";
  return { uid: process.getuid(), pytest: code, state, reparentedToInit: parent === "1" };
}

function githubProof() {
  const classify = (value) => value === "proxy-injected" ? "proxy-injected" : value ? "configured" : "unset";
  const git = (...args) => {
    const result = spawnSync("git", args, { encoding: "utf8" });
    if (result.status !== 0) throw new Error("Unable to resolve validation checkout");
    return result.stdout.trim();
  };
  const repo = git("remote", "get-url", "origin").match(/github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/)?.[1];
  if (!repo) throw new Error("Unable to resolve attached GitHub repository");
  const api = (...args) => spawnSync("gh", ["api", ...args], { encoding: "utf8" });
  const user = api("user", "--jq", ".type");
  // GitHub cannot create a commit status with this state. Distinguish a proxy route denial from GitHub's validation.
  const response = api("--method", "POST", `repos/${repo}/statuses/${git("rev-parse", "HEAD")}`, "-f", "state=invalid-readonly-probe-state");
  const error = `${response.stderr}\n${response.stdout}`;
  const diagnosis = error.includes("Write access to this GitHub API path is not permitted through this proxy") ? "proxy-route-denied" :
    /HTTP 422\b/.test(error) ? "reached-github-validation" :
    /HTTP 403\b/.test(error) ? "other-denial" : "unexpected";
  return {
    gh: classify(process.env.GH_TOKEN),
    github: classify(process.env.GITHUB_TOKEN),
    principal: user.status === 0 && ["User", "Bot"].includes(user.stdout.trim()) ? user.stdout.trim() : "unavailable",
    diagnosis,
  };
}

let cleanup, github;
try { cleanup = await cleanupProof(); } catch (error) { cleanup = { error: error.name }; }
try { github = githubProof(); } catch (error) { github = { error: error.name }; }
const result = JSON.stringify({ cleanup, github });
writeFileSync("iss-14023-cloud-proof-result.json", result + "\n", { flag: "wx" });
console.log(result);
if (cleanup.error || github.error || github.diagnosis === "unexpected") process.exitCode = 1;
