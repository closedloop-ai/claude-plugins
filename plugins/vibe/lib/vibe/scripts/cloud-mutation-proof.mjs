import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { databaseIntegrationArgv } from "./cloud-database-integration.mjs";

export const MUTATION_STREAM = { name: "mutation-proof", start: "VIBE_MUTATION_PROOF_BEGIN", end: "VIBE_MUTATION_PROOF_END" };
export const MUTATION_CLOUD_SCRIPT = "lib/vibe/scripts/cloud-mutation-proof.mjs";
const SHA = /^[a-f0-9]{40}$/;
const SESSION = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url");
const decode = value => JSON.parse(Buffer.from(value, "base64url").toString("utf8"));

/** Resolve the lane to the shipped runner, keeping the ordinary lane's test command for setup selection. */
export function cloudMutationLane(lane, input, { commit, tree, tools, argv }) {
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
  if (lane.cloudE2E || lane.cloudFrozen || lane.capabilityProbe || lane.docker || lane.ciRuntime?.services ||
      lane.databaseWarning || (lane.ciRuntime && !lane.databaseSetup)) {
    throw new Error("cloud mutation proof requires a direct test lane and a verified repository database setup when needed");
  }
  const manifest = { cases: [spec], offset, ...(base ? { base } : {}) };
  const payload = { binding, manifest, ...(lane.databaseSetup ? { argv, setup: lane.databaseSetup } : {}) };
  return {
    ...lane, command: `node ${tools}/${MUTATION_CLOUD_SCRIPT} ${encode(payload)}`,
    // The wrapper starts the pinned setup around both executions of the shared mutant runner.
    databaseSetup: undefined, ciRuntime: undefined,
  };
}

/** Run the repository's database lifecycle around the same CLI used for local and fleet proofs. */
export function runCloudMutationProof({ binding, manifest, argv, setup }, worktree = process.cwd()) {
  const directory = mkdtempSync(path.join(tmpdir(), "vibe-mutation-"));
  const artifact = path.join(directory, "mutation.json");
  try {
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
    rmSync(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = runCloudMutationProof(decode(process.argv[2])); }
  catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
