import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runDetachedMutations } from "../../handoff/scripts/proof-receipts.mjs";
import {
  actorNetworkEnvironment, cloudHostEnvironment, fetchActorPnpm, HOST_SETUP_WARNING, laneGroupSpawn, ownTree, pinnedPnpmVersion,
  prepareActorPnpm, rootSetupGitEnvironment, stageProofBases, validationHostActor,
} from "./cloud-validation-host.mjs";
import { redactSecrets } from "./cloud-redaction.mjs";
import { databaseIntegrationArgv } from "./cloud-database-integration.mjs";
import { desktopMutationBudget, INSTALL_STEP } from "./cloud-desktop-outcomes.mjs";
import { withGitOwner } from "./git-owner.mjs";

export const MUTATION_STREAM = { name: "mutation-proof", start: "VIBE_MUTATION_PROOF_BEGIN", end: "VIBE_MUTATION_PROOF_END" };
export const MUTATION_CLOUD_SCRIPT = "lib/vibe/scripts/cloud-mutation-proof.mjs";
// cse_01H58iag9Badv64Nh5o3EKLe's root install downloaded all 2,231 packages in 20.8 s and its isolated install then hung
// for 2,229 s. Ten minutes leaves a slow registry room and stays far below the mutant call's 2,310 s.
const INSTALL_LIMIT_MS = 600_000;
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

/** What the host runs when Git still refuses a checkout's owner. The host's GIT_ variables go by name, never by value. */
function ownershipRefusal(error) {
  if (!error.message.includes("dubious ownership")) return null;
  const git = spawnSync("git", ["--version"], { encoding: "utf8" });
  const version = git.status === 0 ? git.stdout.trim() : "git version unknown";
  const names = Object.keys(process.env).filter(name => name.startsWith("GIT_")).sort().join(", ") || "none";
  return new Error(`CLOUD_DESKTOP_PREPARATION: Git refused the checkout's owner: ${version}, Node ${process.version}, GIT_ variables: ${names}`);
}

/** Run the repository's database lifecycle around the same CLI used for local and fleet proofs. */
export function runCloudMutationProof({ binding, manifest, argv, setup, desktop }, worktree = process.cwd(), { phase, parent, installLimit = INSTALL_LIMIT_MS } = {}) {
  if (phase && (!desktop || !["mutant", "restored"].includes(phase) || !path.isAbsolute(parent ?? "") ||
      !/^vibe-lane-results-[a-zA-Z0-9]{6}$/.test(path.basename(parent)))) {
    throw new Error("invalid private Desktop phase directory");
  }
  const directory = phase ? path.join(parent, "mutation") : mkdtempSync(path.join(tmpdir(), "vibe-mutation-"));
  const artifact = path.join(directory, "mutation.json");
  let cleanup = !phase;
  let mask;
  try {
    if (desktop) {
      // The import compares each file's executable bits with the commit's, and a stricter host mask would drop some.
      mask = process.umask(0o022);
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
      const asRoot = process.getuid() === 0;
      if (phase !== "restored") {
        if (phase) {
          mkdirSync(directory, { mode: 0o700 });
          cleanup = true;
          // The actor must traverse the generated private root to reach its own checkout.
          if (asRoot) chmodSync(parent, 0o711);
        }
        git(["clone", "--quiet", "--no-hardlinks", "--no-checkout", worktree, checkout]);
        git(["-C", checkout, "checkout", "--quiet", "--detach", binding.head]);
        if (manifest.base !== undefined) stageProofBases(worktree, checkout, [manifest.base]);
        mkdirSync(home, { mode: 0o700 });
      }
      const pin = pinnedPnpmVersion(checkout);
      if (asRoot && phase !== "restored") {
        chmodSync(directory, 0o711);
        // As this user, pnpm's own install of its pinned version once stalled for 39 minutes (r17), so root fetches it.
        if (pin) {
          process.stderr.write(`CLOUD_E2E_STEP Fetch pnpm ${pin} for the isolated Desktop checkout\n`);
          const fetched = fetchActorPnpm(pin, { checkout, home, environment: process.env });
          if (fetched.exitCode !== 0) throw new Error(`CLOUD_DESKTOP_PREPARATION: pnpm ${pin} was not fetched: ${fetched.detail}`);
        }
        ownTree(home, identity);
        ownTree(checkout, identity);
      }
      // The install and both test runs get the settings every other command of this user gets. Each call stages its own
      // CA copies, because both calls share this directory.
      const actor = { ...identity, env: { ...cloudHostEnvironment(process.env, home, home),
        ...actorNetworkEnvironment(process.env, path.join(directory, `ca-${phase ?? "run"}`), identity, asRoot) } };
      const pnpm = prepareActorPnpm(pin, { cwd: checkout, ...actor, timeout: 15_000 },
        { onWarning: warning => process.stderr.write(`${HOST_SETUP_WARNING} ${JSON.stringify(warning)}\n`) });
      if (pnpm.path) actor.env.PATH = pnpm.path;
      if (phase !== "restored") {
        process.stderr.write(INSTALL_STEP + "\n");
        // The output goes straight to the lane's own stream, so it survives whichever limit ends the install.
        const install = spawnSync(...laneGroupSpawn("pnpm", ["install", "--frozen-lockfile"],
          { cwd: checkout, ...actor, stdio: ["ignore", 2, 2] }, { timeout: installLimit }));
        if (install.status !== 0) {
          throw new Error(`CLOUD_DESKTOP_PREPARATION: pnpm install ${install.status === 124
            ? `stopped at its ${installLimit / 1000} s limit` : `exited ${install.status ?? install.signal ?? install.error?.code}`}`);
        }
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
      // The coordinator keeps the evidence and reads the checkout as its owner, without the host's own GIT_ variables.
      const result = withGitOwner({ ...actor, env: rootSetupGitEnvironment(actor.env, checkout) }, () =>
        runDetachedMutations(checkout, binding, manifest, artifact, { desktop, actor, phase: phaseState }));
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
  } catch (error) {
    throw ownershipRefusal(error) ?? error;
  } finally {
    if (mask !== undefined) process.umask(mask);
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
