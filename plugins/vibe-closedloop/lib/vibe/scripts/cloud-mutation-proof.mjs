import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runDetachedMutations } from "../../handoff/scripts/proof-receipts.mjs";
import { cloudHostEnvironment, ownTree, rootSetupGitEnvironment, stageProofBases, validationHostActor } from "./cloud-validation-host.mjs";
import { redactSecrets } from "./cloud-redaction.mjs";
import { databaseIntegrationArgv } from "./cloud-database-integration.mjs";
import { desktopMutationBudget } from "./cloud-desktop-outcomes.mjs";

export const MUTATION_STREAM = { name: "mutation-proof", start: "VIBE_MUTATION_PROOF_BEGIN", end: "VIBE_MUTATION_PROOF_END" };
export const MUTATION_CLOUD_SCRIPT = "lib/vibe/scripts/cloud-mutation-proof.mjs";
const SHA = /^[a-f0-9]{40}$/;
const SESSION = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
const decode = value => JSON.parse(Buffer.from(value, "base64url").toString("utf8"));

/** Resolve the lane to the shipped runner, keeping the ordinary lane's test command for setup selection. */
export function cloudMutationLane(lane, input, { commit, tree, tools, argv, desktop, desktopMutationSetup, expectedMinutes }) {
  const spec = input?.case;
  const { binding, offset = 0, base } = input ?? {};
  if (!binding || Object.keys(binding).length !== 3 || !SESSION.test(binding.sessionId ?? "") ||
      binding.head !== commit || binding.tree !== tree) {
    throw new Error("cloud mutation proof binding must name the lead session, requested commit and exact tree");
  }
  if (!spec || typeof spec !== "object" || spec.command !== lane.command || !Number.isSafeInteger(offset) || offset < 0 ||
      (base !== undefined && !SHA.test(base)) ||
      Object.keys(input).some(key => !["binding", "case", "offset", "base"].includes(key))) {
    throw new Error("cloud mutation proof needs a case with the lane's exact command and a valid offset and base");
  }
  if ((lane.cloudE2E && !desktop) || lane.cloudFrozen || lane.capabilityProbe || lane.docker || lane.ciRuntime?.services ||
      lane.databaseWarning || (lane.ciRuntime && !lane.databaseSetup)) {
    throw new Error("cloud mutation proof requires a direct test lane and a verified repository database setup when needed");
  }
  const manifest = { cases: [spec], offset, ...(base ? { base } : {}) };
  const payload = { binding, manifest, ...(desktop ? { desktop } : {}), ...(lane.databaseSetup ? { argv, setup: lane.databaseSetup } : {}) };
  const command = `node ${tools}/${MUTATION_CLOUD_SCRIPT} ${encode(payload)}`;
  if (desktop) return { ...lane, cloudE2E: command, desktopMutationSetup, desktopMutation: true,
    desktopMutationBudget: desktopMutationBudget(expectedMinutes, spec.timeoutSeconds) };
  return {
    ...lane, command, ...(base ? { proofBase: base } : {}),
    // The wrapper starts the pinned setup around both executions of the shared mutant runner.
    databaseSetup: undefined, ciRuntime: undefined,
  };
}

/** Run the repository's database lifecycle around the same CLI used for local and fleet proofs. */
export function runCloudMutationProof({ binding, manifest, argv, setup, desktop }, worktree = process.cwd(), { phase, parent } = {}) {
  if (phase && (!desktop || !["mutant", "restored"].includes(phase) || !path.isAbsolute(parent ?? "") ||
      !/^vibe-lane-results-[a-zA-Z0-9]{6}$/.test(path.basename(parent)))) {
    throw new Error("invalid private Desktop phase directory");
  }
  const directory = phase ? path.join(parent, "mutation") : mkdtempSync(path.join(tmpdir(), "vibe-mutation-"));
  const artifact = path.join(directory, "mutation.json");
  let cleanup = !phase;
  try {
    if (desktop) {
      if (process.platform !== "linux" || process.env.CLAUDE_CODE_REMOTE !== "true") {
        throw new Error("Desktop mutation proof requires the displayless Claude cloud host");
      }
      const checkout = path.join(directory, "checkout");
      const git = args => {
        const result = spawnSync("git", args, { cwd: worktree, encoding: "utf8" });
        if (result.status !== 0) throw new Error(`CLOUD_DESKTOP_PREPARATION: git ${args[0] === "-C" ? args[2] : args[0]} exited ${result.status}: ${redactSecrets(result.stderr || result.error?.code).trim().slice(-480)}`);
      };
      const home = path.join(directory, "actor-home");
      const identity = validationHostActor();
      const actor = { ...identity, env: cloudHostEnvironment(process.env, home, home) };
      if (phase !== "restored") {
        if (phase) {
          mkdirSync(directory, { mode: 0o700 });
          cleanup = true;
          // The actor must traverse the generated private root to reach its own checkout.
          if (process.getuid() === 0) chmodSync(parent, 0o711);
        }
        git(["clone", "--quiet", "--no-hardlinks", "--no-checkout", worktree, checkout]);
        git(["-C", checkout, "checkout", "--quiet", "--detach", binding.head]);
        if (manifest.base !== undefined) stageProofBases(worktree, checkout, [manifest.base]);
        mkdirSync(home, { mode: 0o700 });
        if (process.getuid() === 0) {
          chmodSync(directory, 0o711);
          ownTree(home, identity);
          ownTree(checkout, identity);
        }
        process.stderr.write("CLOUD_E2E_STEP Install isolated Desktop dependencies\n");
        const install = spawnSync("pnpm", ["install", "--frozen-lockfile"], { cwd: checkout, ...actor, encoding: "utf8" });
        if (install.status !== 0) throw new Error(`CLOUD_DESKTOP_PREPARATION: pnpm install exited ${install.status}: ${redactSecrets(install.stderr || install.stdout || install.error?.code).trim().slice(-480)}`);
      }
      const checkpoint = path.join(directory, "mutant.json");
      const key = createHash("sha256").update(JSON.stringify({ binding, manifest, desktop })).digest("hex");
      let phaseState;
      if (phase === "mutant") {
        phaseState = { save: run => writeFileSync(checkpoint, JSON.stringify({ key, run }), { mode: 0o600, flag: "wx" }) };
      } else if (phase === "restored") {
        const saved = JSON.parse(readFileSync(checkpoint, "utf8"));
        if (saved.key !== key || !saved.run) throw new Error("private Desktop mutant run does not match the requested selection");
        cleanup = true;
        phaseState = { previous: saved.run };
      }
      // The coordinator retains ownership of the evidence, while Git trusts only this exact actor checkout.
      const previous = process.env;
      let result;
      try {
        process.env = rootSetupGitEnvironment(previous, checkout);
        result = runDetachedMutations(checkout, binding, manifest, artifact, { desktop, actor, phase: phaseState });
      } finally { process.env = previous; }
      if (phase === "mutant") { cleanup = false; return 0; }
      process.stdout.write(`${MUTATION_STREAM.start}\n${JSON.stringify(result)}\n${MUTATION_STREAM.end}\n`);
      return result.mutationLog.every(run => run.outcome === "killed") ? 0 : 1;
    }
    const runner = fileURLToPath(new URL("../../handoff/scripts/proof-receipts.mjs", import.meta.url));
    const execute = [process.execPath, runner, "mutation", "--worktree", worktree, "--proof-session",
      JSON.stringify(binding), "--cases-json", encode(manifest), "--out", artifact];
    const command = setup ? databaseIntegrationArgv(setup, argv, file => readFileSync(path.join(worktree, file), "utf8"), execute)
      : [execute[0], execute.slice(1)];
    if (!command) throw new Error("cloud mutation proof's pinned repository database setup changed or is missing");
    const run = spawnSync(...command, { cwd: worktree, stdio: ["ignore", 2, 2] });
    if (run.error) throw run.error;
    if (run.status !== 0) return run.status ?? 1;
    const result = JSON.parse(readFileSync(artifact, "utf8"));
    process.stdout.write(`${MUTATION_STREAM.start}\n${JSON.stringify(result)}\n${MUTATION_STREAM.end}\n`);
    return 0;
  } finally {
    if (cleanup) rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = runCloudMutationProof(decode(process.argv[2]), process.cwd(), { phase: process.argv[3], parent: process.argv[4] }); }
  catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
