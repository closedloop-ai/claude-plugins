import { readTail } from "./file-tail.mjs";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, closeSync, constants, copyFileSync, existsSync, fstatSync, openSync, readSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, lchownSync, statSync, writeFileSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ciSecretRedactor, declaredIdentityRedactor, redactSecrets, redactUserinfo } from "./cloud-redaction.mjs";
import { e2eIdentityEnvironment, e2eIdentityKeys, missingE2eIdentity } from "./cloud-e2e-identity.mjs";
import { dockerRequestDiagnostic, dockerStartCommand, isManagedWebLane, missingDockerDaemon } from "./cloud-validation-container.mjs";
import { databaseIntegrationArgv } from "./cloud-database-integration.mjs";
import { installMutationTool, mutationToolDirectory } from "./cloud-mutation-install.mjs";
import { PLAYWRIGHT_FILE, stagePlaywrightReporter } from "./cloud-playwright-reporter.mjs";
import { isClaudeEvalCommand, sessionEvalEnvironment, sessionEvalProblem } from "./cloud-session-eval.mjs";
export { TOOL_REPO, validTool, mutationToolDirectory } from "./cloud-mutation-install.mjs";
export { redactSecrets, redactUserinfo } from "./cloud-redaction.mjs";

const NO_INPUT = "ignore";
const UNPRIVILEGED_FALLBACK = 65534;
const RANGE = Object.freeze({ first: 20000, last: 39999, width: 32 });
const READY_CHROMIUM = new Map();
const WORKSPACE = /^[A-Za-z0-9_@./:, +%=\[\]-]+$/;
const BROWSER_VERSION = "1.65.0";
const BROWSER_STORE = "/opt/pw-browsers";
const HEADLESS_SHELL = path.join(BROWSER_STORE, "chromium_headless_shell-1254/chrome-headless-shell-linux64/chrome-headless-shell");
// One lane's process group ends here. The full Desktop e2e suite, run as the provider's CI step runs it (4 workers),
// took 22.8 min as one lane on a 4-core cloud VM, build included (cse_01H58iag4UozkuYjYfbQj9Pe, 2026-12-02), against
// 15.3 min on CI's 8 cores. 60 minutes leaves that suite room to grow and stays under the 100-minute run limit.
export const HOST_TIMEOUT = 60 * 60_000;
const SHARED_NODE_BIN = "/opt/vibe-node24/bin";
export const HOST_BATCH_PROTOCOL = 1;
export const HOST_INTERRUPTED_OUTPUT_PROTOCOL = 1;
export const HOST_MACHINE_OUTCOME_PROTOCOL = 1;
export const HOST_MANAGED_WEB_PROTOCOL = 1;
export const HOST_CI_SELECTION_PROTOCOL = 1;
export const HOST_CI_RUNTIME_PROTOCOL = 1;
export const HOST_DOCKER_BOOTSTRAP_PROTOCOL = 1;
export const HOST_MUTATION_SETUP_PROTOCOL = 1;
export const HOST_PROOF_BASE_PROTOCOL = 1;
export const HOST_PLAYWRIGHT_REPORT_PROTOCOL = 1;
export const HOST_COMMA_ARGV_PROTOCOL = 1;
export const HOST_SESSION_EVAL_PROTOCOL = 1;
const E2E_IDENTITY_MISSING = "CLOUD_E2E_IDENTITY_MISSING";
const WEB_REPORT_FILES = ["playwright-results.json", "playwright-results-quarantine.json"];
const REPORT_MAX_BYTES = 32 * 1024 * 1024;

function digest(bytes) { return createHash("sha256").update(bytes).digest("hex"); }

/**
 * An API test lane runs with exactly the environment the provider's CI step gives the same tests: every key matching
 * the recipe's `apiEnvironment.clear` pattern is removed from the lane, then its `values` are set. A committed fixture
 * of test credentials contradicted that step, which sets no credentials, and the repository's own key schema.
 */
export function apiTestEnvironment(env, recipe) {
  const contract = recipe?.apiEnvironment;
  if (!contract || typeof contract.clear !== "string" || !contract.values || typeof contract.values !== "object")
    throw new Error("the provider recipe declares no API test environment");
  const clear = new RegExp(contract.clear);
  return { ...Object.fromEntries(Object.entries(env).filter(([key]) => !clear.test(key))), ...contract.values };
}

/** Reserve an exclusive per-lane range in the cloud host's private state and release it only by exact owner. */
export function reserveCloudPorts(directory, { first, last, width } = RANGE) {
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || !Number.isSafeInteger(width) || width < 2 ||
    first < 1024 || last > 65535 || first + width - 1 > last) throw new Error("cloud port range bounds are invalid");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (let start = first; start + width - 1 <= last; start += width) {
    const claim = path.join(directory, String(start));
    try { mkdirSync(claim, { mode: 0o700 }); }
    catch (error) { if (error.code === "EEXIST") continue; throw error; }
    const token = randomUUID();
    const marker = path.join(claim, "owner");
    try { writeFileSync(marker, token, { mode: 0o600, flag: "wx" }); }
    catch (error) { rmSync(claim, { recursive: true }); throw error; }
    return {
      first: start, last: start + width - 1,
      release() {
        if (existsSync(marker) && readFileSync(marker, "utf8") === token) rmSync(claim, { recursive: true });
      },
    };
  }
  throw new Error("CLOUD_PORT_RANGE_EXHAUSTED: all validation lane ranges are reserved");
}

/** Normalize the two legitimate UTC spellings and reject non-UTC or unrepresentable fixture times. */
export function canonicalGitTimestamp(input) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:Z|\+00:00)$/.test(input ?? "")) throw new Error("a valid UTC Git timestamp is required");
  const d = new Date(input);
  if (Number.isNaN(d.getTime())) throw new Error("a valid UTC Git timestamp is required");
  const normalized = d.toISOString().replace(".000Z", "Z");
  if (normalized.slice(0, 19) !== input.slice(0, 19)) throw new Error("a valid UTC Git timestamp is required");
  return normalized;
}

/**
 * Root setup runs inside the checkout the actor owns, which Git refuses as dubious ownership (cloud session
 * cse_01H58iafQptsijuz7pcNbKBp): trust exactly that checkout for that one command, after the existing entries.
 */
export function rootSetupGitEnvironment(env, checkout) {
  const count = Number(env.GIT_CONFIG_COUNT ?? 0);
  return { ...env, GIT_CONFIG_COUNT: String(count + 1), [`GIT_CONFIG_KEY_${count}`]: "safe.directory", [`GIT_CONFIG_VALUE_${count}`]: checkout };
}

/** Apply the same checkout-only Git trust to child commands. */
export function stepGitEnvironment(env, trusted) {
  return trusted.reduce((settings, directory) => rootSetupGitEnvironment(settings, directory), env);
}

/** Transfer exact proof commits even when the parent fetched them into FETCH_HEAD only. */
export function stageProofBases(source, target, bases) {
  const env = stepGitEnvironment(process.env, [source, path.join(source, ".git"), target, path.join(target, ".git")]);
  const git = (cwd, args) => execFile("git", args, { cwd, env, timeout: 30_000 });
  const exists = (checkout, sha) => git(checkout, ["cat-file", "-e", sha + "^{commit}"]).exitCode === 0;
  for (const sha of new Set(bases)) {
    if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("CLOUD_PROOF_BASE_UNAVAILABLE: invalid proof base commit");
    const fail = (step, result) => {
      const stderr = redactSecrets(result?.stderrTail ?? "").trim().slice(-240);
      throw new Error(`CLOUD_PROOF_BASE_UNAVAILABLE: ${sha}: ${step}${stderr ? ": " + stderr : ""}`);
    };
    if (exists(target, sha)) continue;
    if (!exists(source, sha)) {
      const fetched = git(source, ["fetch", "--no-tags", "origin", sha]);
      if (fetched.exitCode !== 0 || !exists(source, sha)) fail("fetching the base in the parent checkout", fetched);
    }
    const ref = "refs/vibe/proof-base/" + randomUUID();
    const staged = git(source, ["update-ref", ref, sha, ""]);
    if (staged.exitCode !== 0) fail("staging the proof base", staged);
    try {
      const transferred = git(target, ["fetch", "--no-tags", "--update-shallow", source, `${ref}:${ref}`]);
      if (transferred.exitCode !== 0) fail("fetching the base into the lane checkout", transferred);
      if (!exists(target, sha)) fail("verifying the base in the lane checkout");
    } finally {
      const removed = git(source, ["update-ref", "-d", ref, sha]);
      if (removed.exitCode !== 0) fail("removing the temporary parent ref", removed);
    }
  }
}

/** Prepare an isolated lane checkout before any prerequisite or requested lane can run. */
export function prepareValidationCheckout(checkout, target, commit, proofBases = []) {
  const clone = execFile("git", ["clone", "--quiet", "--no-hardlinks", "--no-checkout", checkout, target], { cwd: checkout });
  if (clone.exitCode !== 0) throw new Error(`CLOUD_HOST_SETUP_UNAVAILABLE: git clone exited ${clone.exitCode}: ${redactSecrets(clone.stderrTail || clone.diagnosis)}`);
  const detached = execFile("git", ["checkout", "--quiet", "--detach", commit], { cwd: target });
  if (detached.exitCode !== 0) throw new Error(`CLOUD_HOST_SETUP_UNAVAILABLE: git checkout exited ${detached.exitCode}: ${redactSecrets(detached.stderrTail || detached.diagnosis)}`);
  stageProofBases(checkout, target, proofBases);
}

/** Persist exact trust in the private actor home because Git clears command env for local upload-pack. */
export function stageLaneGitTrust(home, ...repositories) {
  const trusted = repositories.flatMap(directory => [directory, realpathSync(directory)])
    .flatMap(directory => [directory, path.join(directory, ".git")]);
  // The blank entry resets any wildcard from the runner's system config.
  writeFileSync(path.join(home, ".gitconfig"),
    `[safe]\n\tdirectory =\n${trusted.map(directory => `\tdirectory = ${JSON.stringify(directory)}\n`).join("")}`);
  return trusted;
}

const PLAIN_REMOTE = /^(?:(?:https?|git):\/\/|(?:git\+)?ssh:\/\/(?:\w+@)?)(?:[\w.-]+|\[[\da-f:.]+\])(?::\d+)?\/[^@?#\s]*$/i;
const SCP_REMOTE = /^[\w.+-]+@[\w.-]+:[^@?#]+$/;
const LOCAL_REMOTE = /^(?:\/(?!\/)|file:\/\/\/(?!\/)|file:\/\/[\w.-]+\/[^@?#]*$)/i;

/** Resolve the lane origin without copying credentials from the host checkout. */
export function laneOrigin(checkout) {
  const named = spawnSync("git", ["config", "--get", "remote.origin.url"], { cwd: checkout, encoding: "utf8" });
  const url = named.status === 0 ? named.stdout.trim() : "", plain = /^(?:git\+)?ssh:\/\/\w+@/i.test(url) ? url : withoutUserinfo(url);
  if (PLAIN_REMOTE.test(plain) && !/%(?:25)*(?:40|3f|23)/i.test(plain)) return plain;
  if (SCP_REMOTE.test(url) || LOCAL_REMOTE.test(url)) return url;
  return !url || /^(?:\/\/|[^/]+:)/.test(url) ? checkout : path.resolve(checkout, url);
}

/** Let a lane fetch commits beyond the host's shallow checkout. */
export function stageLaneGit(home, checkout, target) {
  const origin = laneOrigin(checkout);
  const source = origin.startsWith("file://") ? fileURLToPath(origin) : path.isAbsolute(origin) ? origin : null;
  // A local upload-pack does its own ownership check. Give it an actor-owned mirror inside the lane checkout.
  const mirror = source ? path.join(target, ".git", "vibe-release-origin") : null;
  if (mirror) {
    const copied = execFile("git", ["clone", "--quiet", "--mirror", "--no-hardlinks", source, mirror],
      { cwd: checkout, env: stepGitEnvironment(process.env, [source, path.join(source, ".git")]) });
    if (copied.exitCode !== 0) {
      throw new Error(`could not stage the lane's release remote: ${redactSecrets(copied.stderrTail || copied.diagnosis)}`);
    }
  }
  const configured = execFile("git", ["remote", "set-url", "origin", mirror ?? origin], { cwd: target });
  if (configured.exitCode !== 0) throw new Error("could not set the lane clone's origin");
  stageLaneGitTrust(home, target, ...(mirror ? [mirror] : []));
}

/** The isolated checkout, private home and Git remote every lane of a plan shares. */
export function prepareLaneCheckout(plan, checkout, directory) {
  const target = path.join(directory, "checkout");
  prepareValidationCheckout(checkout, target, plan.commit, plan.lanes.flatMap(lane => lane.proofBase === undefined ? [] : [lane.proofBase]));
  chmodSync(directory, 0o711);
  const home = path.join(directory, "home");
  mkdirSync(home, { mode: 0o700 });
  stageLaneGit(home, checkout, target);
  return target;
}

/**
 * Standard Git and process environment for the dedicated non-root cloud subprocess. pnpm's home is inside the actor's
 * home, so the pinned pnpm that root setup fetches there is the one every actor command finds.
 */
export function cloudHostEnvironment(current, home, registry, nodeBin = SHARED_NODE_BIN) {
  const settings = Object.entries(current).filter((entry) => ["PATH", "CI", "TERM"].includes(entry[0]));
  const env = Object.fromEntries(settings);
  if (existsSync(path.join(nodeBin, "node"))) env.PATH = [nodeBin, env.PATH].filter(Boolean).join(path.delimiter);
  return { ...env, HOME: home, PLAYWRIGHT_BROWSERS_PATH: BROWSER_STORE, XDG_CACHE_HOME: path.join(home, ".cache"),
    PNPM_HOME: path.join(home, ".local", "share", "pnpm"), TZ: "UTC", LC_ALL: "C", CONTROL_REGISTRY_DIR: registry,
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "log.date", GIT_CONFIG_VALUE_0: "iso-strict-local" };
}

// The host's own registry trust and proxy settings (r18: without them the first registry fetch failed in 1 s, where
// r17's bootstrap with them took 37 s). Root setup keeps them as the host set them. Every command the non-root actor
// runs, a workflow lane's steps and an ordinary lane's command alike (team-lead 2026-11-30, superseding
// the 2026-11-24 attempt-six ruling that the actor never receives them), gets them as stepNetworkEnvironment leaves
// them, proxy URLs without userinfo, and a CA path only root can read as a readable copy (actorCertificates). uv reads
// the system trust store only under UV_NATIVE_TLS or UV_SYSTEM_CERTS, which the cloud sets (r24's `uv sync` warned about
// UV_NATIVE_TLS).
export const HOST_NETWORK = ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "GIT_SSL_CAINFO",
  "NODE_USE_SYSTEM_CA", "NODE_USE_ENV_PROXY", "UV_NATIVE_TLS", "UV_SYSTEM_CERTS", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"];

/** Stage the host's uv executables in the private tools directory the lane actor can search. */
export function stageUvTools(directory, hostPath) {
  const binary = String(hostPath ?? "").split(path.delimiter).filter(path.isAbsolute)
    .map(entry => path.join(entry, "uv")).find(file => existsSync(file) && statSync(file).isFile());
  if (!binary) return null;
  mkdirSync(directory, { recursive: true, mode: 0o755 });
  const resolved = realpathSync(binary);
  copyFileSync(resolved, path.join(directory, "uv"));
  const uvx = path.join(path.dirname(resolved), "uvx");
  if (existsSync(uvx)) copyFileSync(uvx, path.join(directory, "uvx"));
  return directory;
}

/** The host's own registry trust and proxy settings from `current`, and nothing else. */
export function hostNetworkEnvironment(current) {
  return Object.fromEntries(HOST_NETWORK.filter((key) => typeof current[key] === "string").map((key) => [key, current[key]]));
}

/** The environment of a root setup command: the actor's standard environment plus the host's own network settings. */
export function rootSetupEnvironment(env, current, checkout) {
  return rootSetupGitEnvironment({ ...env, ...hostNetworkEnvironment(current) }, checkout);
}

/**
 * An actor's CA and proxy settings, a workflow step's or an ordinary lane's, its proxy values without userinfo through
 * the authority's last `@`, with or without a URL scheme: no proxy credential reaches commit code (V11-5). A value
 * that still holds an `@` is dropped, since what stands before it may be a credential.
 */
function stepNetworkEnvironment(current) {
  return Object.fromEntries(Object.entries(hostNetworkEnvironment(current)).map(([key, value]) =>
    [key, /^https?_proxy$/i.test(key) ? withoutUserinfo(value) : value])
    .filter(([key, value]) => !/^https?_proxy$/i.test(key) || !value.includes("@")));
}

/** `url` without its userinfo, through the authority's last `@`, with or without a URL scheme. */
export function withoutUserinfo(url) {
  return url.replace(/^((?:[a-z][a-z0-9+.-]*:\/\/)?)[^/]*@/i, "$1");
}

/** Whether the actor can search a directory: every component grants it execute by its owner, group or other bits. */
export function actorCanSearch(directory, actor, stat = statSync) {
  for (let current = path.resolve(directory); ; current = path.dirname(current)) {
    let info;
    try { info = stat(current); } catch { return false; }
    const bits = info.uid === actor.uid ? info.mode >> 6 : info.gid === actor.gid ? info.mode >> 3 : info.mode;
    if (!info.isDirectory() || (bits & 1) === 0) return false;
    if (path.dirname(current) === current) return true;
  }
}

// The host CA settings that name a certificate file, and the one that names a certificate directory.
const CA_FILES = ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "GIT_SSL_CAINFO"];
const CA_DIRECTORY = "SSL_CERT_DIR";

/**
 * Whether the actor can read `target` by its mode bits, through every directory above it and above the file a link
 * names; for a directory, also list and search it and read each certificate file in it.
 */
function actorCanRead(target, actor) {
  let real, info;
  try { real = realpathSync(target); info = statSync(real); } catch { return false; }
  const bits = info.uid === actor.uid ? info.mode >> 6 : info.gid === actor.gid ? info.mode >> 3 : info.mode;
  if ((bits & 4) === 0 || !actorCanSearch(path.dirname(target), actor) || !actorCanSearch(path.dirname(real), actor)) return false;
  if (!info.isDirectory()) return true;
  return (bits & 1) !== 0 && readdirSync(real).every((name) => {
    const entry = path.join(real, name);
    try { return !statSync(entry).isFile() || actorCanRead(entry, actor); } catch { return true; }
  });
}

/**
 * The CA settings an actor started by root receives, in a workflow step or an ordinary lane (s5 lint smoke: uv as the actor loaded no CA certificate from a host
 * CA path only root could read). Each CA file, or certificate directory, the host names that the actor cannot read is
 * copied into `directory`, which is root's, 0755, inside the lane's private area and removed with it: a file 0644, and
 * a directory 0755 holding each certificate file under its own name (hash links become copies). That setting names the
 * copy. A setting the actor can read keeps the host's path, and one naming no such file or directory stays as the host
 * set it. Only these CA settings are copied; proxies and everything else pass as stepNetworkEnvironment leaves them.
 */
function actorCertificates(network, directory, actor) {
  const staged = {};
  const copy = (source, target) => { copyFileSync(source, target); chmodSync(target, 0o644); };
  for (const key of [...CA_FILES, CA_DIRECTORY]) {
    const source = network[key];
    if (typeof source !== "string" || !path.isAbsolute(source)) continue;
    let info;
    try { info = statSync(source); } catch { continue; }
    if (!(key === CA_DIRECTORY ? info.isDirectory() : info.isFile()) || actorCanRead(source, actor)) continue;
    if (!existsSync(directory)) { mkdirSync(directory); chmodSync(directory, 0o755); }
    const target = path.join(directory, key);
    if (key === CA_DIRECTORY) {
      mkdirSync(target);
      chmodSync(target, 0o755);
      for (const name of readdirSync(source)) {
        try { if (statSync(path.join(source, name)).isFile()) copy(path.join(source, name), path.join(target, name)); } catch { /* a dangling link is no certificate */ }
      }
    } else copy(source, target);
    staged[key] = target;
  }
  return { ...network, ...staged };
}

/**
 * The CA and proxy settings every command the non-root actor runs receives, a workflow step's and an ordinary lane's
 * alike: proxy URLs without userinfo, and when root started it, a readable copy in `directory` of each CA path only
 * root can read.
 */
export function actorNetworkEnvironment(current, directory, actor, asRoot) {
  const network = stepNetworkEnvironment(current);
  return asRoot ? actorCertificates(network, directory, actor) : network;
}

/** A short, credential-free account of a failed setup command for the lanes it stops. */
function setupFailureDetail(result) {
  const text = [`exit ${result.exitCode ?? "none"}`, result.diagnosis, String(result.stdoutTail ?? "").trim().split("\n").at(-1),
    String(result.stderrTail ?? "").trim().slice(-300)].filter(Boolean).join("; ");
  return redactUserinfo(text).replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 600);
}

/** The pnpm version the checkout's package.json pins in `packageManager`, or null. */
export function pinnedPnpmVersion(checkout) {
  let manifest;
  try { manifest = JSON.parse(readFileSync(path.join(checkout, "package.json"), "utf8")); } catch { return null; }
  const pin = typeof manifest?.packageManager === "string" ? manifest.packageManager : "";
  return /^pnpm@(\d+\.\d+\.\d+(?:-[\w.]+)?)(?:\+.+)?$/.exec(pin)?.[1] ?? null;
}

/**
 * Fetch the pinned pnpm into the actor's home as root, with the host's own network settings; the caller then gives the
 * home to the actor.
 */
export function fetchActorPnpm(pin, { checkout, home, environment, timeout = 300_000 }, run = (command, args, options) =>
  runLaneGroup(command, args, { ...options, encoding: "utf8", stdio: [NO_INPUT, "pipe", "pipe"] }, { timeout: options.timeout })) {
  const fetched = run("pnpm", ["--version"], { cwd: checkout,
    env: rootSetupEnvironment(cloudHostEnvironment(environment, home, home), environment, checkout), timeout });
  const exitCode = fetched.exitCode === 0 && String(fetched.stdoutTail).trim().split("\n").at(-1) === pin ? 0 : 1;
  return { exitCode, detail: exitCode === 0 ? "" : setupFailureDetail(fetched) };
}

// One package repair for the environment's setup template and for root setup before any validation lane (team-lead,
// 2026-11-25: "so a stale cached image self-heals on every validate whether or not the environment script was
// re-pasted"). A cached image can hold packages dpkg unpacked but never configured: r24 left zsh and zsh-common there
// at a conffile prompt with no input, and CI's own zsh install then exited 100. The repair finishes any interrupted
// configuration without a prompt, keeping existing conffiles, then requires that no package is left partly installed.
// cloud-env-setup.sh holds these exact lines (cloud-setup-proof.test.mjs); `$SUDO` is empty as root.
const PARTLY_INSTALLED = `  partly() {
    dpkg-query -W -f='\${Status} \${binary:Package}\\n' \\
      | awk 'NF && ($2 != "ok" || ($3 != "installed" && $3 != "config-files" && $3 != "not-installed")) { print $4 ":" $3 }'
  }
`;
export const PACKAGE_REPAIR = `${PARTLY_INSTALLED}  dpkg-query -W >/dev/null || { echo "dpkg-query failed" >&2; exit 1; }
  $SUDO env DEBIAN_FRONTEND=noninteractive dpkg --force-confdef \\
    --force-confold --configure -a </dev/null \\
    || { echo "dpkg --configure -a failed" >&2; exit 1; }
  [ -z "$(partly)" ] \\
    || { echo "dpkg left packages partly installed: $(partly | tr '\\n' ' ')" >&2; exit 1; }
`;
// Where a workflow validation's plan records the repair, for every lane it runs.
export const PACKAGE_REPAIR_FILE = "package-repair.json";

/**
 * Run PACKAGE_REPAIR as root on a host with a dpkg database, or return null when there is none to repair here. The
 * result names the packages that were partly installed before it ran, so a validation shows what a stale image held.
 */
export function repairHostPackages({ environment = process.env, uid = process.getuid?.(), database = "/var/lib/dpkg/status", run = execFile } = {}) {
  if (uid !== 0 || !existsSync(database)) return null;
  // dpkg requires ldconfig and start-stop-daemon on PATH.
  const options = { env: { PATH: `${environment.PATH ?? "/usr/bin:/bin"}:/usr/local/sbin:/usr/sbin:/sbin`, SUDO: "" }, timeout: 300_000 };
  const before = run("sh", ["-c", `${PARTLY_INSTALLED}  partly`], options);
  const repaired = run("sh", ["-c", PACKAGE_REPAIR], options);
  return { exitCode: repaired.exitCode, partlyInstalled: before.exitCode === 0 ? before.stdoutTail.split("\n").filter(Boolean) : null,
    detail: repaired.exitCode === 0 ? "" : setupFailureDetail(repaired) };
}

function processResult(child) {
  const exitCode = Number.isInteger(child.status) ? child.status : child.error?.code === "ETIMEDOUT" ? 124 : 78;
  return { exitCode, stdoutTail: String(child.stdout ?? ""), stderrTail: String(child.stderr ?? ""),
    diagnosis: child.error ? String(child.error.code ?? child.error.message) : child.signal ? `terminated by ${child.signal}` : "",
    ...(child.signal ? { signal: child.signal } : {}) };
}

function execFile(command, args, options) {
  return processResult(spawnSync(command, args, { ...options, timeout: options.timeout ?? HOST_TIMEOUT, encoding: "utf8",
    stdio: [NO_INPUT, "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024 }));
}

const LANE_TIMED_OUT = "CLOUD_HOST_LANE_TIMEOUT";
// Inline so the single-file runner needs no second file. It runs as the runner's own user, which can always execute
// the runner's node, and starts the lane, under the actor's uid and gid when given, as the leader of its own process
// group; the actor cannot execute the runner's node in the cloud (r19 EACCES). At the limit it ends that whole group
// (SIGTERM, then SIGKILL after the grace period): a timeout that signals only the direct child leaves a hung
// grandchild holding the lane (r17).
const LANE_GROUP = `const { spawn } = require("node:child_process");
const [limit, grace, uid, gid, command, ...args] = process.argv.slice(1);
const identity = uid === "" ? {} : { uid: Number(uid), gid: Number(gid) };
const spawnFailed = (error) => { process.stderr.write(String(error.code ?? error.message) + "\\n"); process.exit(127); };
let child;
try { child = spawn(command, args, { stdio: "inherit", detached: true, ...identity }); } catch (error) { spawnFailed(error); }
let timedOut = false;
const group = (signal) => { if (child.pid > 1) try { process.kill(-child.pid, signal); } catch {} };
const end = () => { timedOut = true; group("SIGTERM"); setTimeout(() => group("SIGKILL"), Number(grace)).unref(); };
const timer = setTimeout(end, Number(limit));
process.on("SIGTERM", () => { group("SIGKILL"); process.exit(143); });
child.on("error", (error) => { clearTimeout(timer); spawnFailed(error); });
child.on("exit", (code, signal) => {
  clearTimeout(timer);
  if (timedOut) { group("SIGKILL"); process.stderr.write("${LANE_TIMED_OUT}\\n"); process.exit(124); }
  if (signal) { process.removeAllListeners("SIGTERM"); process.kill(process.pid, signal); }
  process.exit(code ?? 1);
});`;

/** The supervisor's spawn: the runner's own node and identity; only the lane child takes `options.uid` and `options.gid`. */
export function laneGroupSpawn(command, args, options, { timeout = HOST_TIMEOUT, grace = 10_000 } = {}) {
  const { uid, gid, ...own } = options;
  const identity = Number.isInteger(uid) ? [String(uid), String(gid ?? uid)] : ["", ""];
  return [process.execPath, ["-e", LANE_GROUP, "--", String(timeout), String(grace), ...identity, command, ...args],
    { ...own, timeout: timeout + grace + 30_000 }];
}

/** Run one lane in its own process group; at `timeout` the whole group ends, never only the direct child. */
export function runLaneGroup(command, args, options, { timeout = HOST_TIMEOUT, grace = 10_000 } = {}) {
  const child = spawnSync(...laneGroupSpawn(command, args, options, { timeout, grace }));
  const result = processResult(child);
  const stderr = typeof options.stdio?.[2] === "number" ? readTail(options.stdio[2]) : result.stderrTail;
  if (result.exitCode === 124 && stderr.trimEnd().endsWith(LANE_TIMED_OUT)) {
    result.timeoutBudgetSeconds = Math.round(timeout / 1000);
    result.diagnosis = `ETIMEDOUT: the lane's process group was ended after ${result.timeoutBudgetSeconds} s`;
  }
  return result;
}

const EXEC_FORMAT_ERROR = /Exec format error|\bENOEXEC\b/i;

/** Check a failed lane's private stream without returning or buffering its contents. */
function streamHasExecFormatError(fd) {
  const size = fstatSync(fd).size;
  const buffer = Buffer.alloc(Math.min(size, 64 * 1024));
  let previous = "";
  for (let offset = 0; offset < size;) {
    const read = readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (!read) break;
    offset += read;
    const text = previous + buffer.toString("latin1", 0, read);
    // Delay an apparent word boundary at the end of a chunk until the next byte is known.
    if (EXEC_FORMAT_ERROR.test(offset < size ? text + "_" : text)) return true;
    previous = text.slice(-32);
  }
  return false;
}

/** Inspect only the executable header. A Turbo parent can run successfully and still fail to spawn a child. */
function executableFormat(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) return "not a regular file";
    const header = Buffer.alloc(64);
    const length = readSync(fd, header, 0, header.length, 0);
    if (length >= 2 && header[0] === 0x23 && header[1] === 0x21) return "script with shebang";
    if (header.toString("utf8", 0, length).startsWith("# pnpm's native binary replaces this file")) return "pnpm placeholder script without a shebang";
    const magic = length >= 4 ? header.readUInt32BE(0) : 0;
    if (length >= 20 && magic === 0x7f454c46 && [1, 2].includes(header[5])) {
      const machine = header[5] === 1 ? header.readUInt16LE(18) : header.readUInt16BE(18);
      const arch = ({ 3: "ia32", 40: "arm", 62: "x64", 183: "arm64", 243: "riscv64" })[machine];
      return `ELF ${arch ?? `e_machine=${machine}`}${arch && process.platform === "linux" && arch !== process.arch ? " (architecture differs from lane host)" : ""}`;
    }
    if ([0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe].includes(magic)) {
      return `Mach-O${process.platform === "darwin" ? "" : " (operating system differs from lane host)"}`;
    }
    if (length === header.length && header.readUInt16BE(0) === 0x4d5a) {
      const offset = header.readUInt32LE(60);
      const signature = Buffer.alloc(4);
      if (offset >= header.length && offset <= 1024 * 1024 &&
          readSync(fd, signature, 0, signature.length, offset) === signature.length && signature.readUInt32BE(0) === 0x50450000) {
        return `Windows PE${process.platform === "win32" ? "" : " (operating system differs from lane host)"}`;
      }
    }
    return "unrecognized executable format";
  } finally { closeSync(fd); }
}

export const HOST_SETUP_WARNING = "CLOUD_HOST_SETUP_WARNING";
const EXEC_DIRECT = 'const file=process.argv[1]; process.execve(file,[file,"--version"],process.env)';
const INSTALL_LINK = 'const fs=require("node:fs"); const [link,file]=process.argv.slice(1); const tmp=link+"."+process.pid+".new"; fs.symlinkSync(file,tmp); try { fs.renameSync(tmp,link); } finally { fs.rmSync(tmp,{force:true}); }';
const within = (directory, file) => file.startsWith(directory + path.sep);
const corepackPnpm = (env, pin) => path.join(env.XDG_CACHE_HOME ?? path.join(env.HOME, ".cache"), "node", "corepack", "v1", "pnpm", pin);

function pnpmPackage(directory, pin) {
  try {
    const manifest = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
    return manifest.name === "pnpm" && manifest.version === pin && manifest.bin?.pnpm === "pnpm";
  } catch { return false; }
}

/** Check the real launch path with execve, which cannot fall back to a shell on ENOEXEC. */
export function repairPnpmLauncher(file, pin, { env, timeout = 15_000, ...actorOptions }, run = execFile) {
  const options = { ...actorOptions, env, timeout };
  const describe = () => {
    try { return executableFormat(file); } catch (error) { return `unreadable (${error.code ?? "error"})`; }
  };
  const node = (args) => run("node", args, options);
  const correct = result => result.exitCode === 0 && String(result.stdoutTail).trim().split("\n").at(-1) === pin;
  const check = target => node(["-e", EXEC_DIRECT, "--", target]);
  const initial = describe();
  let result;
  if (initial !== "pnpm placeholder script without a shebang") {
    result = check(file);
    if (correct(result)) return { file, format: initial };
  }
  let repairResult;
  try {
    const ownedHome = realpathSync(env.HOME), target = realpathSync(file);
    const pkg = path.dirname(target);
    if (within(ownedHome, target)) {
      const native = [pkg, corepackPnpm(env, pin)]
        .filter(directory => pnpmPackage(directory, pin))
        .map(directory => path.join(directory, "pnpm-native"))
        .find(candidate => existsSync(candidate) && correct(check(candidate)));
      if (native) repairResult = node(["-e", INSTALL_LINK, "--", file, native]);
      else if (pnpmPackage(pkg, pin) && existsSync(path.join(pkg, "install.js"))) repairResult = node([path.join(pkg, "install.js")]);
    }
  } catch (error) { repairResult = { diagnosis: error.code ?? "pnpm package manifest could not be read" }; }
  result = check(file);
  const format = describe();
  if (correct(result)) return { file, format, repaired: true };
  const reason = [setupFailureDetail(result), repairResult && repairResult.exitCode !== 0 && setupFailureDetail(repairResult)].filter(Boolean).join(". ");
  return { file, format, warning: redactSecrets(`pnpm ${pin} launcher ${file} (${format}) failed direct execution: ${reason}. Install the pinned pnpm with its lifecycle scripts and platform optional dependency enabled.`) };
}

/** The version manager's shim wins over the outer launcher, which may only work through a shell. */
function actorPnpmLauncher(pin, env) {
  const selected = path.join(env.PNPM_HOME, ".tools", "pnpm", pin, "bin", "pnpm");
  if (existsSync(selected)) return selected;
  const corepack = path.join(corepackPnpm(env, pin), "pnpm");
  if (existsSync(corepack)) return corepack;
  return (env.PATH ?? "").split(path.delimiter).filter(path.isAbsolute)
    .map(directory => path.join(directory, "pnpm")).find(existsSync);
}

/** Share the pinned launcher between managed, portable and workflow lanes using the actor's permissions. */
export function prepareActorPnpm(pin, options, { run = execFile, onWarning = () => {} } = {}) {
  const file = pin && actorPnpmLauncher(pin, options.env);
  if (!file) return {};
  const outcome = repairPnpmLauncher(file, pin, options, run);
  if (outcome.warning) onWarning(outcome.warning);
  const bin = path.dirname(file);
  return { ...outcome, ...(!outcome.warning && { path: [bin, options.env.PATH].filter(Boolean).join(path.delimiter) }) };
}

/** Attach the setup advice to a lane only when the rejected executable matches. */
export function pnpmLauncherCause(outcome, evidence) {
  return outcome.warning && evidence.includes("CLOUD_EXEC_FORMAT: rejected executable") && evidence.includes(outcome.file + ":")
    ? `Likely cause: ${outcome.warning}` : null;
}

/** Keep failed executable paths and their headers, excluding traced argv. */
function rejectedExecutableDiagnosis(trace, cwd) {
  const matches = new Set();
  for (const line of trace.split("\n")) {
    if (!/\)\s+= -1 ENOEXEC\b/.test(line)) continue;
    const quoted = /\bexecve(?:at)?\((?:[^,]+, )?("(?:[^"\\]|\\.)*"),/.exec(line)?.[1];
    if (!quoted) continue;
    try {
      const target = JSON.parse(quoted);
      if (!target || /[\x00-\x1f\x7f]/.test(target)) continue;
      matches.add(`${target}: ${executableFormat(path.resolve(cwd, target))}`);
    } catch { /* The fixture may have removed its executable or changed its working directory. */ }
    if (matches.size >= 4) break;
  }
  return [...matches].join("; ");
}

/** Collect bounded executable evidence while the exact lane checkout and actor home still exist. */
function execFormatDiagnosis(result, command, options, descriptors = []) {
  if (result.exitCode === 0) return null;
  const rejected = rejectedExecutableDiagnosis(result.execTrace ?? "", options.cwd);
  if (rejected) return redactSecrets(`CLOUD_EXEC_FORMAT: rejected executable on ${process.platform}/${process.arch}; ${rejected}`);
  const observed = EXEC_FORMAT_ERROR.test(`${result.stderrTail}\n${result.stdoutTail}\n${result.diagnosis}`);
  if (!observed && !descriptors.toReversed().some(streamHasExecFormatError)) return null;
  const directories = [
    path.join(options.cwd, "node_modules", ".bin"),
    ...String(options.env.PATH ?? "").split(path.delimiter).filter(Boolean),
  ];
  const names = [...new Set([path.basename(command), "pnpm", "node", "turbo"])];
  const candidates = names.map(name => {
    for (const directory of directories) {
      try {
        const file = realpathSync(path.resolve(options.cwd, directory, name));
        if (!(statSync(file).mode & 0o111)) continue;
        return { name, file, format: executableFormat(file) };
      } catch { /* This candidate disappeared or was unreadable; inspect the next PATH entry. */ }
    }
    return { name, format: "not found" };
  });
  const formats = candidates.map(({ name, format }) => `${name}: ${format}`).join("; ");
  const locations = candidates.filter(({ file }) => file).map(({ name, file }) => `${name}=${file}`).join("; ");
  // Retain each candidate's format before path detail if the outcome reporter must shorten the diagnostic.
  return redactSecrets(`CLOUD_EXEC_FORMAT: Exec format error on ${process.platform}/${process.arch}; candidate executables: ${formats}${locations ? `; paths: ${locations}` : ""}`);
}

/** Direct lane streams into private files so verbose output never terminates the child or masks its exit. */
function runLane(command, args, options, streamFiles, limits, requestedCommand, findTracer, traceFirst = false, clean) {
  const descriptors = [];
  const traceFile = streamFiles.stdout + ".exec-trace";
  const started = Date.now();
  const remaining = () => limits.timeout - (Date.now() - started);
  const trace = (tracer, stdio, timeout) => {
    writeFileSync(traceFile, "", { mode: 0o600, flag: "wx" });
    if (process.getuid?.() === 0) lchownSync(traceFile, options.uid ?? 0, options.gid ?? 0);
    return runLaneGroup(tracer, ["-f", "-qq", "-s", "4096", "-e", "trace=execve,execveat", "-e", "status=failed",
      "-o", traceFile, "--", command, ...args], { ...options, stdio }, { ...limits, timeout });
  };
  try {
    for (const channel of ["stdout","stderr"]) {
      descriptors.push(openSync(streamFiles[channel], clean ? "a+" : "wx+", 0o600));
    }
    const stdio = [NO_INPUT, ...descriptors];
    const tracer = traceFirst ? findTracer?.(options, remaining()) : null;
    const result = tracer && remaining() > 0 ? trace(tracer, stdio, remaining())
      : runLaneGroup(command, args, { ...options, stdio }, traceFirst ? { ...limits, timeout: Math.max(1, remaining()) } : limits);
    for (const [position,channel] of ["stdout","stderr"].entries()) result[channel+"Tail"] = clean ? ciStreamTail(descriptors[position], clean) : readTail(descriptors[position]);
    const fallback = execFormatDiagnosis(result, requestedCommand, options, descriptors);
    if (fallback && !existsSync(traceFile) && remaining() > 0) {
      const retryTracer = findTracer?.(options, remaining());
      // Keep the original failure and stdout/stderr. The one replay is solely for failed exec evidence.
      if (retryTracer && remaining() > 0) trace(retryTracer, [NO_INPUT, "ignore", "ignore"], remaining());
    }
    if (result.exitCode !== 0 && existsSync(traceFile)) {
      const fd = openSync(traceFile, "r");
      try {
        const size = fstatSync(fd).size, bytes = Buffer.alloc(Math.min(512 * 1024, size));
        readSync(fd, bytes, 0, bytes.length, size - bytes.length);
        result.execTrace = bytes.toString("utf8");
      } finally { closeSync(fd); }
    }
    const diagnosis = result.execTrace ? execFormatDiagnosis(result, requestedCommand, options, descriptors) : fallback;
    delete result.execTrace;
    if (diagnosis) {
      result.diagnosis = clean ? clean(diagnosis) : diagnosis;
      appendFileSync(streamFiles.stderr, `\n${result.diagnosis}\n`);
    }
    if (result.exitCode === null) result.notRun = result.diagnosis || "the lane ended without an exit code";
    return {...result,streamFiles};
  } finally {
    for (const descriptor of descriptors) closeSync(descriptor);
    rmSync(traceFile, { force: true });
  }
}

const CONTROL_PYTHON_MISSING = "control-lane: python3 not found for loopback fallback";
const CONTROL_PYTHON_FAILED = "control-lane: python3 loopback fallback failed";
const CONTROL_BIND_FAILED = "control-lane: loopback bind failed";

// Linux ifreq holds the 16-byte interface name followed by a union whose flags member is a short. Reserve the
// full 64-bit struct size and preserve every flag except the IFF_UP bit we set.
const CONTROL_LOOPBACK_IOCTL = `import fcntl, socket, struct, sys

sys.tracebacklimit = 0
SIOCGIFFLAGS, SIOCSIFFLAGS, IFF_UP = 0x8913, 0x8914, 0x1
request = bytearray(40)
struct.pack_into("16s", request, 0, b"lo")
with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
    fcntl.ioctl(sock, SIOCGIFFLAGS, request)
    flags, = struct.unpack_from("H", request, 16)
    struct.pack_into("H", request, 16, flags | IFF_UP)
    fcntl.ioctl(sock, SIOCSIFFLAGS, request)`;

// Each exit 78 prints one line naming both causes: why ip could not bring loopback up and why the fallback could not.
const CONTROL_LAUNCH = `oneline() (IFS='
'; set -f; set -- $1; IFS=' '; printf '%s' "$*")
if ! { ip_error=$(ip link set lo up 2>&1 >&3 3>&-); } 3>&1; then
  [ -z "$ip_error" ] || printf '%s\n' "$ip_error" >&2
  ip_cause="ip link set lo up failed: $(oneline "$ip_error")"
  if ! command -v python3 >/dev/null 2>&1; then
    echo "${CONTROL_PYTHON_MISSING} ($ip_cause)" >&2
    exit 78
  fi
  if ! { python_error=$(python3 -IS -c '${CONTROL_LOOPBACK_IOCTL}' 2>&1 >&3 3>&-); } 3>&1; then
    echo "${CONTROL_PYTHON_FAILED}: $(oneline "$python_error") ($ip_cause)" >&2
    exit 78
  fi
fi
exec setpriv --inh-caps=-all --ambient-caps=-all -- "$@"`;

/** Keep the actor UID and both namespaces. Across exec, only loopback setup inherits namespace CAP_NET_ADMIN. */
function inControlNamespace(binary, args) {
  return ["unshare", ["--user", "--map-current-user", "--net", "--keep-caps", "--",
    "setpriv", "--inh-caps=-all,+net_admin", "--ambient-caps=-all,+net_admin", "--",
    "sh", "-ec", CONTROL_LAUNCH, "control-lane", binary, ...args]];
}

// Match the isolated allocator: adjacent ports in its fixed range, with dual-stack wildcard binds.
const CONTROL_PAIR_PROBE = `const net = require('node:net');
async function bind(port) {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port, host: '::', ipv6Only: false }, resolve);
  });
  return server;
}
async function probe() {
  for (let port = 3200; port < 3999; port += 2) {
    const open = [];
    try {
      open.push(await bind(port));
      open.push(await bind(port + 1));
      return;
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
    } finally {
      for (const server of open) server.close();
    }
  }
  throw new Error('no free app/api port pair in 3200-3999');
}
probe().catch(error => { console.error(error.message); process.exitCode = 1; });`;

/**
 * Prove the setup script's pinned Chromium launches headless for the lane user before allowing a browser lane. The setup
 * script installs it into the root-owned store as root; the lane user only reads it. An install run as the lane user
 * (uid 65534) failed before any spec: Playwright locks the store first (EACCES on /opt/pw-browsers/__dirlock).
 */
export function prepareHostChromium(cwd, { environment, run = execFile, actor, home }) {
  let lock;
  try { lock = readFileSync(path.join(cwd, "pnpm-lock.yaml")); }
  catch { return { exitCode: 78, stdoutTail: "", stderrTail: "", diagnosis: "no committed pnpm lockfile for Chromium setup" }; }
  const key = `${realpathSync(cwd)}:${home}:${actor.uid}:${digest(lock)}`;
  if (READY_CHROMIUM.has(key)) return READY_CHROMIUM.get(key);
  const credentialFree = { cwd, env: environment, ...actor, timeout: 120_000 };
  const revision = run("test", ["-x",HEADLESS_SHELL], credentialFree);
  if (revision.exitCode !== 0) return {...revision,diagnosis:"required Chromium headless shell revision 1254 is missing"};
  const version = run("pnpm", ["exec","playwright","--version"], credentialFree);
  if (version.exitCode !== 0 || version.stdoutTail.trim() !== "Version " + BROWSER_VERSION) {
    return {...version,exitCode:78,diagnosis:"workspace Playwright differs from the installed browser setup " + BROWSER_VERSION};
  }
  const probe = path.join(home, "chromium-preflight.png");
  const launched = run("pnpm", ["exec", "playwright", "screenshot", "--browser=chromium", "data:text/html,probe", probe], credentialFree);
  if (launched.exitCode === 0) READY_CHROMIUM.set(key, launched);
  return launched;
}

/** One diagnostic format for dispatch and execution. Keep untrusted argv fragments bounded and redacted. */
function hostArgvError(lane, word, rule, fix) {
  const label = redactSecrets(String(lane)).replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 100);
  const rejected = redactSecrets(String(word)).slice(0, 140);
  return Object.assign(new Error(`lane ${label} rejected word ${JSON.stringify(rejected)}: ${rule}`), { code: "CLOUD_HOST_ARGV", fix });
}

/** Decode quotes around literal argv fragments without interpreting shell expansions. */
export function literalArgv(command, lane = "(unnamed)") {
  const words = [];
  let current = "", quote = "", started = false;
  for (const ch of command.trim()) {
    if (quote) {
      if (ch === quote) quote = "";
      else current += ch;
    } else if (ch === "'" || ch === '"') { quote = ch; started = true; }
    else if (/\s/.test(ch)) {
      if (started) words.push(current);
      current = ""; started = false;
    } else { current += ch; started = true; }
  }
  if (quote) throw hostArgvError(lane, current, "literal argv requires closing quotes", "close the quote");
  if (started) words.push(current);
  return words;
}

const ENTRY_POINTS = ["node", "pnpm", "uv", "pytest", "ruff", "pyright"];

/**
 * Check the decoded program and arguments against the managed host's allowed entry points. The words are spawned as
 * argv, so a comma is literal. Pass `commas: false` for a pinned runner that predates HOST_COMMA_ARGV_PROTOCOL.
 */
export function routeArgv(command, bootstrap, lane = "(unnamed)", docker = false, { commas = true } = {}) {
  const words = literalArgv(command, lane);
  const [program] = words;
  const nodeTest = program === "node" && words.includes("--test");
  const nodeTestGlob = /^[A-Za-z0-9_./*?{},\[\]-]+$/;
  const rejected = words.find((word) => !(WORKSPACE.test(word) && (commas || !word.includes(","))) && !(nodeTest && nodeTestGlob.test(word)));
  if (rejected !== undefined) {
    if (WORKSPACE.test(rejected)) throw hostArgvError(lane, rejected, "the pinned runner does not accept a comma",
      "pass the values as separate arguments, or pin a runtimeTool whose runner accepts a comma");
    throw hostArgvError(lane, rejected, "only literal workspace arguments and Node test globs are allowed",
      "write the argument as plain text, or put the command in a committed script and run that script with node");
  }
  const dockerCli = docker && ["docker", "docker-compose"].includes(program);
  if (!dockerCli && (!program || ![...ENTRY_POINTS, bootstrap].includes(program))) {
    throw hostArgvError(lane, program ?? "", "entry point must be on the runner's allowlist or be its declared bootstrap",
      `start the command with one of ${ENTRY_POINTS.join(", ")}`);
  }
  return words;
}

/** Normalize equivalent pnpm entry points for prerequisite selection and serial typechecking. */
export function canonicalCloudArgv(words) {
  if (words[0] !== "pnpm") return words;
  const args = words.slice(1).map(word => word === "-F" ? "--filter" : word.replace(/^-F=/, "--filter="));
  while (["-w", "--workspace-root"].includes(args[0])) args.shift();
  if (["run", "exec"].includes(args[0])) args.shift();
  if (args[0] === "turbo" && args[1] === "run") args.splice(1, 1);
  return ["pnpm", ...args];
}

/** Turbo task names belong to the selected binary before the task argument separator. */
export function cloudTurboTasks(argv,read) {
  if (argv[0] !== "pnpm") return [];
  const end=argv.indexOf("--"), words=argv.slice(1,end < 0 ? undefined : end);
  while (["-w","--workspace-root"].includes(words[0])) words.shift();
  const binary=words[0] === "exec";
  if (binary) words.shift();
  if (words.shift() !== "turbo") return [];
  if (!binary && read) {
    try { if (JSON.parse(read("package.json"))?.scripts?.turbo) return []; } catch { /* A missing manifest cannot shadow the binary. */ }
  }
  if (words[0] === "run") words.shift();
  const tasks=[];
  for (let i=0;i<words.length;i++) {
    const word=words[i];
    if (["--filter","-F","--concurrency","--cwd","--output-logs","--cache-dir","--env-mode"].includes(word)) i++;
    else if (!word.startsWith("-")) tasks.push(word);
  }
  return tasks;
}

// Ask the installed command registry before expanding shorthand. Use a private empty directory
// so help cannot evaluate a checkout's own configuration or select/download another toolchain.
const scriptLookups = new Map();
function pnpmScriptShorthand(name, manager) {
  if (manager !== undefined && !/^pnpm@\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(manager)) return false;
  const identity = JSON.stringify([process.env.PATH,manager,name]);
  if (!scriptLookups.has(identity)) {
    const cwd = mkdtempSync(path.join(os.tmpdir(),"pnpm-command-"));
    try {
      if (manager) writeFileSync(path.join(cwd,"package.json"),JSON.stringify({packageManager:manager}));
      const probe = spawnSync("pnpm",["help",name],{cwd,encoding:"utf8",timeout:5000,
        env:{PATH:process.env.PATH,HOME:os.homedir(),COREPACK_ENABLE_NETWORK:"0",LC_ALL:"C"}});
      if (probe.error || probe.status !== 0) throw new Error("cannot verify pnpm command precedence for "+name);
      const lines = probe.stdout.trim().split(/\r?\n/);
      const version = /^Version (\d+)\./.exec(lines[0]);
      if (!version) throw new Error("unrecognized pnpm help response for "+name);
      const absent = lines.at(-1) === 'No results for "'+name+'"';
      // pnpm 11 explicitly permits these built-in command names to be overridden by root package scripts.
      const overridable = version[1] === "11" && ["rebuild","rb","setup","deploy","clean","purge"].includes(name);
      scriptLookups.set(identity,absent || overridable);
    } finally { rmSync(cwd,{recursive:true,force:true}); }
  }
  return scriptLookups.get(identity);
}

/** A committed root script that delegates directly to one literal Turbo typecheck can share its execution policy. */
export function cloudTypecheckArgv(argv, read) {
  if (argv[0] !== "pnpm" || !read) return argv;
  let index = 1;
  while (["-w","--workspace-root"].includes(argv[index])) index++;
  if (argv[index] === "exec") return argv;
  const explicit = argv[index] === "run";
  if (explicit) index++;
  const scriptName = argv[index];
  if (!scriptName || scriptName.startsWith("-")) return argv;
  let target, literal, manager;
  try {
    const manifest = JSON.parse(read("package.json"));
    manager = manifest?.packageManager;
    const script = manifest?.scripts?.[scriptName];
    if (typeof script !== "string") return argv;
    literal = routeArgv(script);
    target = canonicalCloudArgv(literal);
  } catch { return argv; }
  if (target[2] !== "typecheck" || !cloudTurboTasks(literal,read).includes("typecheck")) return argv;
  // Only package selection may qualify this exact committed alias. Other scripts execute as written.
  for (let i=3; i<target.length; i++) {
    if (target[i] === "--filter" && target[i+1] && !target[i+1].startsWith("-")) { i++; continue; }
    if (!/^--filter=.+/.test(target[i])) return argv;
  }
  if (!explicit && !pnpmScriptShorthand(scriptName,manager)) return argv;
  return [...literal,...argv.slice(index+1)];
}

/** Hand a tree root setup wrote to the actor, links included, so its commands own what they run in. */
export function ownTree(root, actor) {
  lchownSync(root, actor.uid, actor.gid);
  if (lstatSync(root).isDirectory()) for (const entry of readdirSync(root)) ownTree(path.join(root, entry), actor);
}

/** Use a host account with no privilege escalation, or drop root to the locked-down Linux uid/gid before argv execution. */
export function validationHostActor({ uid = process.getuid?.(), gid = process.getgid?.() } = {}) {
  if (!Number.isSafeInteger(uid) || !Number.isSafeInteger(gid)) throw new Error("cloud runtime cannot establish a Unix user");
  return uid === 0 ? { uid: UNPRIVILEGED_FALLBACK, gid: UNPRIVILEGED_FALLBACK } : { uid, gid: gid || uid };
}

/** Copy the JSON result that a lane wrote in its own checkout into the checkout that publishes it. */
export function copyLegacyResult({ checkout, target, file, actor }) {
  const source = realpathSync(path.join(target, file));
  const output = path.join(checkout, file);
  const folder = path.dirname(output);
  let present = folder;
  while (!existsSync(present)) present = path.dirname(present);
  if (!source.startsWith(target + path.sep) || realpathSync(present) !== present) {
    throw new Error("the legacy result artifact leaves its checkout");
  }
  // Parse the authorized file as the user that ran the lane before sending its bytes across the process boundary.
  const readJson = 'const body = require("node:fs").readFileSync(process.argv[1], "utf8"); JSON.parse(body); process.stdout.write(body)';
  const artifact = execFile("node", ["-e", readJson, "--", source], { cwd: target, ...actor });
  if (artifact.exitCode !== 0) throw new Error("the runner could not read a valid legacy JSON result artifact");
  mkdirSync(folder, { recursive: true });
  // Remove a committed copy or link first, so the exclusive write never follows a link.
  rmSync(output, { force: true });
  writeFileSync(output, artifact.stdoutTail, { flag: "wx", mode: 0o600 });
}

function skipped(name, why) { return { name, exitCode: null, notRun: why, stdoutTail: "", stderrTail: "", diagnosis: why }; }

/** A lane receipt is a regular file with a single shell exit code. */
function readDatabaseExit(file) {
  if (!file) return undefined;
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!fstatSync(fd).isFile()) return undefined;
    const bytes = Buffer.alloc(5);
    const size = readSync(fd, bytes, 0, bytes.length, 0);
    const value = bytes.toString("utf8", 0, size);
    return /^\d{1,3}\n$/.test(value) && Number(value) <= 255 ? Number(value) : undefined;
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** Snapshot only Playwright JSON written by this lane, before another lane can replace it. */
function webReportSnapshot(root, before, streams) {
  const reports = {};
  for (const [index, file] of WEB_REPORT_FILES.entries()) {
    const source = path.join(root, file);
    let fd;
    try {
      fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.size > BigInt(REPORT_MAX_BYTES)) continue;
      const version = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      if (!streams) reports[file] = version;
      else if (before[file] !== version) {
        const target = streams.stdout + `.playwright-${index}`;
        const bytes = Buffer.alloc(Number(stat.size));
        if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) continue;
        writeFileSync(target, bytes, { flag: "wx", mode: 0o600 });
        reports[file] = target;
      }
    } catch { /* The runner may fail before it writes a report. Its stream evidence is still available. */ }
    finally { if (fd !== undefined) closeSync(fd); }
  }
  return reports;
}

/** The CI step's exact argv, allowing the equivalent forms of package selectors. */
export function ciCommandKey(command) {
  try {
    return JSON.stringify(canonicalCloudArgv(literalArgv(command)).flatMap(word => {
      const selector = /^(--filter|--dir|-C)=(.*)$/.exec(word);
      return selector ? selector.slice(1) : [word];
    }));
  } catch { return null; }
}

function sameCiCommand(left, right) {
  const key = ciCommandKey(left);
  return key !== null && key === ciCommandKey(right);
}

const CI_ROUTE = "CLOUD_CI_SERVICES_UNAVAILABLE";
const CI_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEALTH_OPTION = /^--health-(cmd|interval|timeout|retries|start-period|start-interval)$/;
const CI_INSTALL = /(?:^|[;&|\n])\s*(?:(?:corepack\s+)?(?:pnpm|npm|yarn)\s+(?:install|ci|i)\b|uv\s+sync\b)/m;
const CI_CHECK = /(?:^|[;&|\n])\s*(?:pnpm\s+(?:(?:--filter(?:=|\s+)\S+|--dir(?:=|\s+)\S+|run)\s+)*(?:test|lint|typecheck|check)(?=[:\s]|$)|node\s+--test\b)/m;

function ciDirectory(value) {
  return /^(?:\.|(?:\.\/)?[\w.-]+(?:\/[\w.-]+)*)$/.test(value) && !value.split("/").includes("..");
}

const CI_SHELL_WRAPPER = /^bash ((?:[\w.-]+\/)*[\w.-]+\.sh) (bash|sh) (-e|--noprofile --norc -eo pipefail) \{0\}$/;

function ciShellSupported(shell) {
  const wrapper = CI_SHELL_WRAPPER.exec(shell);
  return shell === "bash" || shell === "sh" || Boolean(wrapper && ciDirectory(wrapper[1]));
}

/** Keep a committed CI shell adapter in the call chain while passing the selected command as shell input. */
function ciShellCommand(root, shell, script) {
  if (shell === "bash") return ["bash", ["-eo", "pipefail", "-c", script]];
  if (shell === "sh") return ["sh", ["-ec", script]];
  const [, file, interpreter, flags] = CI_SHELL_WRAPPER.exec(shell);
  const target = path.join(root, file);
  if (!existsSync(target) || realpathSync(target) !== target || !lstatSync(target).isFile()) throw new Error("the committed CI shell adapter is unavailable");
  return ["bash", [target, interpreter, ...flags.split(" "), "-c", script]];
}

function ciQuotedArgv(command, args) {
  return [command, ...args].map(word => "'" + word.replaceAll("'", "'\"'\"'") + "'").join(" ");
}

function healthOptions(options) {
  if (options === undefined || options === "") return [];
  if (typeof options !== "string" || /\$\{\{|\0/.test(options)) return null;
  let args;
  try { args = literalArgv(options); } catch { return null; }
  const result = [];
  const seen = new Set();
  for (let at = 0; at < args.length; at++) {
    const word = args[at];
    const equals = word.indexOf("=");
    const flag = equals < 0 ? word : word.slice(0, equals);
    const option = HEALTH_OPTION.exec(flag)?.[1];
    const value = equals < 0 ? args[++at] : word.slice(equals + 1);
    if (!option || seen.has(flag) || !value || value.startsWith("--")) return null;
    seen.add(flag);
    result.push(flag, value);
  }
  return result;
}

/** Convert literal GitHub service declarations to Docker input without interpreting runner expressions. */
export function ciServicePlan(declared) {
  if (declared === undefined || declared === null) return { services: [], omittedEnv: [] };
  if (typeof declared !== "object" || Array.isArray(declared)) return { unsupported: "the service mapping is invalid" };
  const services = [], omittedEnv = [], used = new Set();
  for (const [name, service] of Object.entries(declared)) {
    const unsupported = reason => ({ unsupported: `service ${name}: ${reason}` });
    if (!service || typeof service !== "object" || Object.keys(service).some(key => !["image", "ports", "env", "options"].includes(key))) {
      return unsupported("the CI service has unsupported fields");
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9_./:@-]*$/.test(service.image ?? "")) return unsupported("the image is not a literal Docker reference");
    const health = healthOptions(service.options);
    if (!health) return unsupported("only literal Docker health options are supported");
    const declaredEnv = service.env ?? {};
    if (typeof declaredEnv !== "object" || Array.isArray(declaredEnv)) return unsupported("the service environment mapping is invalid");
    const env = {};
    for (const [key, value] of Object.entries(declaredEnv)) {
      if (!CI_ENV_NAME.test(key) || !["string", "number", "boolean"].includes(typeof value)
        || /[\r\n\0]/.test(String(value))) return unsupported("the environment requires a literal single-line value for each key");
      if (String(value).includes("$" + "{{")) omittedEnv.push(key);
      else env[key] = value;
    }
    const ports = [];
    if (service.ports !== undefined && !Array.isArray(service.ports)) return unsupported("the port list is invalid");
    for (const port of service.ports ?? []) {
      const mapping = /^(?:(\d{1,5}):)?(\d{1,5})(\/(?:tcp|udp|sctp))?$/.exec(String(port));
      if (!mapping) return unsupported("the port mapping is not literal");
      const [, host, container, protocol = "/tcp"] = mapping;
      const external = host && `${Number(host)}${protocol}`;
      if (Number(container) < 1 || Number(container) > 65535 || host && (Number(host) < 1 || Number(host) > 65535 || used.has(external))) {
        return unsupported("the port mapping is out of range or already used by this job");
      }
      if (external) used.add(external);
      ports.push(`127.0.0.1:${host ?? ""}:${container}${protocol}`);
    }
    services.push({ name, image: service.image, env, ports, health });
  }
  return { services, omittedEnv };
}

/** Prepare only the requested suite, ignoring GitHub's scheduling condition for that explicit request. */
export function ciStepRuntime(plan) {
  const { suite } = plan;
  const usesServices = plan.usesServices && !CI_INSTALL.test(suite.run);
  const service = ciServicePlan(usesServices ? plan.services : undefined);
  const before = usesServices ? plan.before.filter(step => !step.conditional && !step.directSkip
    && !CI_INSTALL.test(step.run) && !CI_CHECK.test(step.run)) : [];
  const stepOmissions = [suite, ...before].flatMap(step => step.omittedEnv);
  const omittedEnv = [...new Set([...stepOmissions, ...(service.omittedEnv ?? [])])].sort();
  if (!Object.keys(suite.env).length && !omittedEnv.length && !usesServices) return null;
  const unsupported = service.unsupported ?? suite.directSkip ?? ([suite, ...before].some(step =>
    !ciDirectory(step.directory) || !ciShellSupported(step.shell)) ? "the CI step needs an unsupported working directory or shell" : null);
  return { ...service, unsupported, env: suite.env, directory: suite.directory, shell: suite.shell, before, omittedEnv, usesServices };
}

/** Start committed database services with private input and release exactly the containers this lane owns. */
function startCiServices(services, { run, cleanup, work, cwd, environment, startDocker }) {
  const containers = [];
  const env = Object.fromEntries(["PATH", "HOME", "DOCKER_HOST", "XDG_RUNTIME_DIR"]
    .filter(key => environment[key]).map(key => [key, environment[key]]));
  const docker = (args, timeout) => run("docker", args, { cwd, env, timeout });
  const release = () => {
    for (const name of containers) cleanup("docker", ["rm", "--force", name], { cwd, env, timeout: 10_000 });
  };
  if (!services.length) return { release };
  const info = docker(["info", "--format", "{{.ServerVersion}}"], 10_000);
  if (info.exitCode !== 0) {
    const setup = startDocker ? run("bash", ["-c", startDocker()], { cwd, env: environment, timeout: 120_000 }) : info;
    if (setup.exitCode !== 0) return { release, problem: ["Docker setup failed", setupFailureDetail(setup)].filter(Boolean).join(": ") };
  }
  try {
    for (const service of services) {
      const name = "vibe-ci-" + randomUUID();
      const file = path.join(work, name + ".env");
      containers.push(name);
      try {
        writeFileSync(file, Object.entries(service.env ?? {}).map(([key, value]) => `${key}=${value}\n`).join(""), { mode: 0o600, flag: "wx" });
        const ports = service.ports.flatMap(port => ["--publish", port]);
        const started = docker(["run", "--detach", "--name", name, "--env-file", file, ...ports, ...service.health, service.image], 120_000);
        if (started.exitCode !== 0) return { release, problem: [`service ${service.name} could not start`, setupFailureDetail(started)].filter(Boolean).join(": ") };
      } finally { rmSync(file, { force: true }); }
      const healthy = service.health.includes("--health-cmd");
      let ready = false;
      for (let attempt = 0; attempt < 60; attempt++) {
        const state = docker(["inspect", "--format", "{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}", name], 5_000);
        const status = String(state.stdoutTail ?? "").trim();
        if (state.exitCode !== 0 || ["exited", "dead", "unhealthy"].includes(status)) break;
        if (status === "healthy" || !healthy && status === "running") { ready = true; break; }
        run("sleep", ["1"], { cwd, env, timeout: 2_000 });
      }
      if (!ready) return { release, problem: `service ${service.name} did not become healthy` };
    }
  } catch (error) {
    release();
    throw error;
  }
  return { release };
}

function readCiRuntime(root, lane, workflowSuiteSteps) {
  const { file, job, sha256, step } = lane.ciRuntime;
  if (!/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(file) || !/^[\w-]+$/.test(job)
    || !Number.isSafeInteger(step) || step < 0 || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error("invalid committed CI runtime reference");
  const workflowFile = path.join(root, file);
  if (!existsSync(workflowFile) || realpathSync(workflowFile) !== workflowFile || !lstatSync(workflowFile).isFile()) {
    throw new Error("CI runtime source must be a committed regular file");
  }
  const yaml = readFileSync(workflowFile, "utf8");
  if (digest(yaml) !== sha256) throw new Error("CI runtime workflow digest differs from the committed plan");
  let plan;
  try { plan = workflowSuiteSteps(yaml, { job, index: step }); }
  catch { throw new Error("CI runtime reference does not match the committed workflow"); }
  if (!sameCiCommand(plan.suite.run.trim().replace(/\\\r?\n/g, " "), lane.command)) throw new Error("CI runtime step does not match the requested command");
  const runtime = ciStepRuntime(plan);
  if (!runtime || runtime.unsupported) throw new Error(runtime?.unsupported ?? "no usable committed CI environment");
  return runtime;
}

function ciWorkingDirectory(root, directory) {
  const resolved = path.resolve(root, directory);
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) throw new Error("CI runtime working directory is unavailable");
  const cwd = realpathSync(resolved);
  if (cwd !== root && !cwd.startsWith(root + path.sep)) throw new Error("CI runtime working directory escapes the checkout");
  return cwd;
}

function runtimeRedactor(runtime) {
  return ciSecretRedactor(runtime.env, ...runtime.before.map(step => step.env), ...runtime.services.map(service => service.env));
}

/** Match the existing managed web runner; a container daemon check and root prerequisites never use E2E identity. */
function hostE2eIdentityKeys(lane, contract) {
  if (lane.prerequisite || !lane.container || !isManagedWebLane(lane)) return [];
  return e2eIdentityKeys(contract?.data?.recipes?.e2e);
}

function scrubCiOutcome(result, clean) {
  return { ...result, stdoutTail: clean(result.stdoutTail), stderrTail: clean(result.stderrTail),
    ...(result.diagnosis ? { diagnosis: clean(result.diagnosis) } : {}), ...(result.notRun ? { notRun: clean(result.notRun) } : {}) };
}

/** Give this actor access to the daemon socket for the lifetime of its requested lane. */
function leaseDockerSocket(socket, gid) {
  const original = lstatSync(socket);
  if (!original.isSocket()) throw new Error("Docker did not create a Unix socket");
  lchownSync(socket, original.uid, gid);
  try { chmodSync(socket, original.mode | 0o060); }
  catch (error) { lchownSync(socket, original.uid, original.gid); throw error; }
  return () => {
    const current = lstatSync(socket, { throwIfNoEntry: false });
    if (current?.ino !== original.ino || current.dev !== original.dev) return;
    chmodSync(socket, original.mode);
    lchownSync(socket, original.uid, original.gid);
  };
}

/**
 * Execute a committed plan with a non-root child, dedicated state and a port lease for every lane. Workspace
 * preparation runs before requested lanes and leaves each result available to the existing per-lane importer.
 */
export function runCloudHostPlan({ checkout, directory, lanes, uid, gid, environment = process.env,
  contract, run = execFile, provision = ownTree, allocate = reserveCloudPorts, browser = prepareHostChromium, leaseDirectory,
  install = null, provisioned = false, onLane = () => {}, onLaneStart = () => {}, onWarning = () => {}, now = Date.now, laneLimits,
  containerCommand, containerResult, workflowSuiteSteps,
  startDocker = () => dockerStartCommand(contract?.data?.recipes?.cloudValidation), dockerSocket = "/var/run/docker.sock", repair = run === execFile ? repairHostPackages : () => null, deadline = Infinity, startServices = true,
  residentProbe = null, privateTemp = false, session = null,
  traceExecutable = process.platform === "linux" ? "/usr/bin/strace" : null,
}) {
  const actor = validationHostActor({ uid, gid });
  const root = realpathSync(checkout);
  const work = realpathSync(directory);
  const home = path.join(work, "home");
  const leases = leaseDirectory ?? path.join(work, "ports");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(leases, { recursive: true, mode: 0o700 });
  const asRoot = (uid ?? process.getuid?.()) === 0;
  if (asRoot && !provisioned) { provision(root, actor); provision(home, actor); }
  // An ordinary lane's actor gets the host's CA and proxy settings as a workflow step's does (AC-10); each call stages
  // its own copies, because the setup and lane phases share the work directory.
  const actorNetwork = actorNetworkEnvironment(environment, path.join(work, `ca-${randomUUID()}`), actor, asRoot);
  const tools = path.join(work, "portable-uv");
  if (asRoot && !existsSync(tools) && (/\buv\s/.test(install ?? "") || lanes.some(lane => /^uv\s/.test(lane.command) || lane.name === "pre-pr-batch"))) {
    stageUvTools(tools, environment.PATH);
  }
  const laneEnvironment = existsSync(tools) ? { ...environment, PATH: tools + path.delimiter + environment.PATH } : environment;

  const streams = run === execFile ? mkdtempSync(path.join(work,"streams-")) : null;
  if (streams) chmodSync(streams, 0o711);
  let prerequisiteFailure;
  let prerequisiteDetail = "";
  const limits = () => ({ ...laneLimits, timeout: Math.max(1, Math.min(laneLimits?.timeout ?? HOST_TIMEOUT, deadline - now())) });
  const boundedRun = Number.isFinite(deadline) ? (command, args, options) =>
    run(command, args, { ...options, timeout: Math.min(options.timeout ?? HOST_TIMEOUT, limits().timeout) }) : run;
  // Environment setup is not a lane (operator ruling 2026-11-24 on AC-68, item 116): the provider's declared services
  // start once as root before any lane, and every lane command, a lane's tests included, still runs as the actor.
  const servicesStarted = now();
  if (asRoot && startServices) {
    for (const service of contract?.data?.recipes?.cloudValidation?.rootServices ?? []) {
      const started = /^[a-z0-9][a-z0-9.-]{0,63}$/.test(service)
        ? boundedRun("service", [service, "start"], { cwd: root, env: { PATH: environment.PATH ?? "/usr/sbin:/usr/bin:/sbin:/bin" }, timeout: 120_000 })
        : { exitCode: 78 };
      if (started.exitCode !== 0) { prerequisiteFailure = `root setup: service ${service} start`; break; }
    }
  }
  if (asRoot && startServices && (contract?.data?.recipes?.cloudValidation?.rootServices ?? []).length) {
    onLane({ name: "root services", exitCode: prerequisiteFailure ? 1 : 0 }, (now() - servicesStarted) / 1000);
  }
  // The package repair the workflow path runs, once as root before any lane. One that finds nothing to finish stays out
  // of the lane list.
  if (asRoot && !provisioned && !prerequisiteFailure) {
    const started = now(), repaired = repair({ run: boundedRun });
    if (repaired && repaired.exitCode !== 0) { prerequisiteFailure = "root setup: package repair"; prerequisiteDetail = repaired.detail; }
    if (repaired && (repaired.exitCode !== 0 || repaired.partlyInstalled?.length)) {
      onLane({ name: "root package repair", exitCode: repaired.exitCode }, (now() - started) / 1000);
    }
  }
  // Root setup also fetches the checkout's pinned pnpm into the actor's home, so no actor command self-installs it
  // (team-lead, 2026-11-24, attempt six); the actor then owns what it wrote.
  const pinned = pinnedPnpmVersion(root);
  if (pinned && asRoot && !provisioned && !prerequisiteFailure) {
    const started = now();
    const { exitCode, detail } = fetchActorPnpm(pinned, { checkout: root, home, environment, timeout: Math.min(300_000, limits().timeout) },
      run === execFile ? undefined : run);
    provision(home, actor);
    if (exitCode !== 0) { prerequisiteFailure = `root setup: pnpm ${pinned}`; prerequisiteDetail = detail; }
    onLane({ name: `root pnpm ${pinned}`, exitCode }, (now() - started) / 1000);
  }
  const actorEnv = { ...cloudHostEnvironment(laneEnvironment, home, home), ...actorNetwork,
    // The lane actor already owns its private home, even when the controller is root.
    ...(privateTemp ? { TMPDIR: home } : {}) };
  const onlyResidentProbe = residentProbe && lanes.length === 1 && lanes[0].capabilityProbe;
  const pnpm = prerequisiteFailure || onlyResidentProbe ? {} : prepareActorPnpm(pinned, {
    cwd: root, env: actorEnv, ...actor, timeout: Math.min(15_000, limits().timeout),
  }, { run: boundedRun, onWarning });
  if (pnpm.path) actorEnv.PATH = pnpm.path;
  const reserved = [];
  try {
    if (install && !prerequisiteFailure) {
      const options = { cwd: root, env: actorEnv, ...actor };
      const result = run === execFile
        ? runLaneGroup("sh", ["-ec", install], { ...options, stdio: [NO_INPUT, "pipe", "pipe"], encoding: "utf8" }, { timeout: Math.min(20 * 60_000, limits().timeout) })
        : run("sh", ["-ec", install], options);
      if (result.exitCode !== 0) { prerequisiteFailure = "dependency install"; prerequisiteDetail = setupFailureDetail(result); }
    }
    if (install && prerequisiteFailure) {
      const failure = { ...skipped(prerequisiteFailure, prerequisiteDetail || prerequisiteFailure), exitCode: 1 };
      onLane(failure, 0);
      return [failure];
    }
    let triedInstallingTracer = false;
    const findTracer = (options, remaining) => {
      if (!traceExecutable || remaining <= 0) return null;
      const until = Date.now() + remaining;
      if (!existsSync(traceExecutable) && asRoot && process.platform === "linux" && !triedInstallingTracer) {
        triedInstallingTracer = true;
        runLaneGroup("apt-get", ["-o", "Acquire::Retries=2", "install", "-y", "--no-install-recommends", "strace"],
          { env: { ...hostNetworkEnvironment(environment), PATH: "/usr/sbin:/usr/bin:/sbin:/bin" }, stdio: [NO_INPUT, "ignore", "ignore"] },
          { timeout: Math.min(60_000, remaining) });
      }
      const timeout = Math.min(5000, until - Date.now());
      // Restricted hosts may have strace installed without permission to trace a child.
      return timeout > 0 && existsSync(traceExecutable) &&
        execFile(traceExecutable, ["-qq", "-e", "trace=execve", "-e", "status=failed", "--", "/usr/bin/true"], { ...options, timeout }).exitCode === 0
        ? traceExecutable : null;
    };
    for (const lane of lanes) reserved.push(allocate(leases));
    const runOne = (lane, index, streamFiles) => {
      if (prerequisiteFailure) return skipped(lane.name, `prerequisite ${prerequisiteFailure} failed${prerequisiteDetail ? ": " + prerequisiteDetail : ""}`);
      if (now() >= deadline) return skipped(lane.name, "the cloud lane batch reached its execution budget");
      // Never the lane user: a refused eval does not run at all, and nothing but this exact command gets the session's user.
      if (isClaudeEvalCommand(lane.command)) {
        const problem = sessionEvalProblem({ lane, session, target: root, environment, run: boundedRun });
        if (problem) return skipped(lane.name, problem);
        const [command, ...args] = literalArgv(lane.command, lane.name);
        const options = { cwd: root, env: sessionEvalEnvironment(environment, cloudHostEnvironment(environment, home, home).PATH) };
        const result = streamFiles ? runLane(command, args, options, streamFiles, limits(), command) : boundedRun(command, args, options);
        return { name: lane.name, ...result, runtime: { uid: process.getuid?.() } };
      }
      if (lane.prerequisite && lane.mutationSetup) {
        const result = installMutationTool(lane.mutationSetup, { cwd: root, env: environment }, boundedRun);
        if (result.exitCode !== 0) prerequisiteFailure = lane.name;
        else if (asRoot) provision(path.join(root, mutationToolDirectory(lane.mutationSetup.commit)), actor);
        // The outcome writer verifies both files for every setup lane that ran.
        if (streamFiles) {
          for (const channel of ["stdout", "stderr"]) {
            writeFileSync(streamFiles[channel], redactSecrets(result[channel + "Tail"] ?? ""), { flag: "wx", mode: 0o600 });
          }
        }
        return { name: lane.name, ...result, ...(streamFiles ? { streamFiles } : {}) };
      }
      if (residentProbe && lane.capabilityProbe) {
        const options = { cwd: root, env: environment };
        const result = streamFiles ? runLane(process.execPath, [residentProbe], options, streamFiles, limits(), process.execPath)
          : boundedRun(process.execPath, [residentProbe], options);
        return { name: lane.name, ...result };
      }
      if (lane.container === true) {
        if (!containerCommand || !containerResult) throw new Error("containerized web E2E requires the shipped managed container runner");
        const argv = containerCommand(lane.command, (file) => {
          const target = path.join(root, file);
          if (!lstatSync(target).isFile() || realpathSync(target) !== target) throw new Error("the committed container input must be a regular file");
          return readFileSync(target, "utf8");
        }, contract?.data?.recipes?.cloudValidation);
        const listOnly = argv[1]?.at(-2) === "--" && argv[1].at(-1) === "--list";
        if (!listOnly && isManagedWebLane(lane)) {
          const missing = missingE2eIdentity(contract?.data?.recipes?.e2e, environment);
          if (missing.length) {
            const diagnosis = `${E2E_IDENTITY_MISSING}: lane ${lane.name} requires ${missing.join(", ")} before stack startup`;
            return { name: lane.name, exitCode: 78, diagnosis, stderrTail: diagnosis, stdoutTail: "" };
          }
        }
        // Only declared identity reaches the browser runner.
        const identity = e2eIdentityEnvironment(hostE2eIdentityKeys(lane, contract), environment);
        const clean = Object.keys(identity).length ? declaredIdentityRedactor(identity) : null;
        const env = { ...rootSetupEnvironment(cloudHostEnvironment(environment, home, leases), environment, root), ...identity };
        if (environment.CLAUDE_CODE_REMOTE === "true") env.CLAUDE_CODE_REMOTE = "true";
        const options = { cwd: root, env };
        const before = streamFiles ? webReportSnapshot(root) : {};
        const config = !listOnly ? contract?.data?.recipes?.cloudValidation?.webPlaywrightConfig : undefined;
        let restore;
        try { restore = stagePlaywrightReporter(root, config); }
        catch (error) { return skipped(lane.name, `Playwright reporter setup failed: ${redactSecrets(error.message)}`); }
        let result;
        try {
          result = streamFiles ? runLane(...argv, options, streamFiles, limits(), argv[0], findTracer, false, clean) : boundedRun(...argv, options);
        } finally { restore(); }
        const outcome = containerResult(clean ? scrubCiOutcome(result, clean) : result);
        const reports = streamFiles && outcome.exitCode !== 0 ? webReportSnapshot(root, before, streamFiles) : null;
        return { name: lane.name, ...outcome, ...(reports && Object.keys(reports).length ? { reports } : {}) };
      }
      const ports = reserved[index];
      const registry = path.join(home, `control-${index}-${ports.first}-${ports.last}`);
      mkdirSync(registry, { recursive: true, mode: 0o700 });
      if ((uid ?? process.getuid?.()) === 0) provision(registry, actor);
      const env = { ...actorEnv, CONTROL_REGISTRY_DIR: registry };
      const read = file => readFileSync(path.join(root,file),"utf8");
      const [command, ...args] = cloudTypecheckArgv(routeArgv(lane.command, contract?.data?.recipes?.bootstrap?.command, lane.name, lane.docker === true), read);
      const [,program] = canonicalCloudArgv([command,...args]);
      if (cloudTurboTasks([command,...args],read).includes("typecheck")) {
        const separator = args.indexOf("--");
        const forwarded = separator < 0 ? [] : args.splice(separator);
        for (let i=0; i<args.length;) {
          if (args[i] === "--concurrency") args.splice(i,2);
          else if (args[i].startsWith("--concurrency=")) args.splice(i,1);
          else i++;
        }
        args.push("--concurrency=1",...forwarded);
      }
      if (command === "pnpm" && program === "typecheck") env.TURBO_TYPECHECK_CONCURRENCY = "1";
      let laneEnv = env;
      try { if (lane.apiTest === true) laneEnv = apiTestEnvironment(env, contract?.data?.recipes?.cloudValidation); }
      catch (error) { return skipped(lane.name, `${error.message}; run in the remote heavy slot (fleet.sh <orchDir> remote slot heavy)`); }
      // A setup lane runs the repository's own bootstrap, which tells a Claude cloud session from a local checkout by
      // this marker; without it the bootstrap wrote local stub settings that the API lanes refuse.
      if (lane.prerequisite === true && environment.CLAUDE_CODE_REMOTE === "true") laneEnv = { ...laneEnv, CLAUDE_CODE_REMOTE: "true" };
      // Environment setup (the repository bootstrap and the workspace builds the lanes depend on) runs as root, and the
      // actor then owns what it wrote. As the actor, a workspace build's pnpm self-install of the pinned version stalled
      // with no CPU for 39 minutes while the same bootstrap finished in 37 s as root (r17).
      const rootSetup = asRoot && lane.prerequisite === true;
      const runtime = lane.ciRuntime ? readCiRuntime(root, lane, workflowSuiteSteps) : null;
      const clean = runtime ? runtimeRedactor(runtime) : null;
      const cwd = runtime ? ciWorkingDirectory(root, runtime.directory) : root;
      if (runtime) laneEnv = { ...laneEnv, ...runtime.env };
      // Root bootstrap must never search the actor-owned package manager directory.
      const options = rootSetup
        ? { cwd, env: rootSetupEnvironment({ ...laneEnv, PATH: laneEnvironment.PATH }, environment, root) }
        : { cwd, env: laneEnv, ...actor };
      if (command === "pnpm" && args.slice(0, 3).join(" ") === "control up web") {
        args.push("--app-port", String(ports.first), "--api-port", String(ports.first + 1));
      }
      const preflight = lane.browser ? browser(root, { environment: env, run: boundedRun, actor, home }) : null;
      let validCommand = runtime && !["bash", "sh"].includes(runtime.shell)
        ? ciShellCommand(root, runtime.shell, "exec " + ciQuotedArgv(command, args)) : [command, args];
      let witness;
      let witnessDir;
      if (lane.databaseSetup) {
        witnessDir = mkdtempSync(path.join(home, "database-result-"));
        witness = path.join(witnessDir, "exit");
        if (asRoot && !rootSetup) provision(witnessDir, actor);
        const withDatabase = databaseIntegrationArgv(lane.databaseSetup, [command, ...args], read, undefined, witness);
        if (withDatabase) validCommand = withDatabase;
        else onWarning(`Warning [CLOUD_DATABASE_SETUP_MISSING]: lane ${lane.name} needs the pinned repository database setup.`);
      }
      // Nested control tests select from their own fixed port range. Give them a fresh loopback namespace.
      if (lane.isolateControlPorts) validCommand = inControlNamespace(...validCommand);
      const failedPreflight = preflight && preflight.exitCode !== 0;
      const runCommand = (binary, args, options, tracer, traceFirst = false, requestedCommand = binary) => streamFiles
        ? runLane(binary, args, options, streamFiles, limits(), requestedCommand, tracer, traceFirst, clean)
        : boundedRun(binary, args, options);
      let includingBrowser, services, releaseDocker, testExit;
      try {
        if (lane.docker === true && !failedPreflight) {
          const setup = boundedRun("bash", ["-c", startDocker()], {
            cwd: root, env: rootSetupEnvironment(laneEnvironment, environment, root), timeout: 390_000,
          });
          if (setup.exitCode !== 0) return { ...skipped(lane.name, `Docker setup failed: ${setupFailureDetail(setup)}`), exitCode: setup.exitCode };
          if (asRoot) {
            try { releaseDocker = leaseDockerSocket(dockerSocket, actor.gid); }
            catch (error) { return { ...skipped(lane.name, `Docker socket access failed: ${error.message}`), exitCode: 78 }; }
          }
        }
        if (runtime && !failedPreflight) {
          try { services = startCiServices(runtime.services, { run: boundedRun, cleanup: run, work, cwd, environment, startDocker }); }
          catch { throw new Error("the Docker service operation failed"); }
          if (services.problem) throw new Error(services.problem);
          for (const step of runtime.before) {
            if (now() >= deadline) throw new Error("the cloud lane reached its execution budget during CI preparation");
            const prepared = runCommand(...ciShellCommand(root, step.shell, step.run), {
              ...options, cwd: ciWorkingDirectory(root, step.directory), env: { ...env, ...step.env },
            });
            if (prepared.exitCode !== 0) {
              const result = { ...prepared, diagnosis: "a committed CI preparation step failed" };
              return { name: lane.name, ...scrubCiOutcome(result, clean) };
            }
          }
        }
        includingBrowser = failedPreflight
          ? { ...preflight, stderrTail:redactSecrets([preflight.stderrTail,preflight.diagnosis].filter(Boolean).join("\n")), diagnosis: "Chromium preflight failed" }
          : runCommand(...validCommand, options, findTracer, command === "pnpm" && program === "test:lint", command);
      } finally {
        try {
          testExit = readDatabaseExit(witness);
        } finally {
          try { services?.release(); } finally {
            try { releaseDocker?.(); } finally { if (witnessDir) rmSync(witnessDir, { recursive: true, force: true }); }
          }
        }
      }
      if (witness && !failedPreflight && testExit === undefined) {
        const notRun = "no selected test result was seen in the database setup lane";
        onWarning(`Warning [CLOUD_DATABASE_TEST_UNSEEN]: ${lane.name}: ${notRun}`);
        const unrun = { ...includingBrowser, exitCode: null, notRun,
          diagnosis: [includingBrowser.diagnosis, notRun].filter(Boolean).join("\n") };
        return { name: lane.name, ...(clean ? scrubCiOutcome(unrun, clean) : unrun) };
      }
      if (witness && includingBrowser.exitCode === 0 && testExit !== undefined) includingBrowser.exitCode = testExit;
      if (includingBrowser.exitCode !== 0 && !lane.docker && !runtime?.services &&
          missingDockerDaemon([includingBrowser.stderrTail, includingBrowser.stdoutTail].join("\n"))) {
        const diagnostic = dockerRequestDiagnostic(lane.name);
        includingBrowser.diagnosis = [diagnostic, includingBrowser.diagnosis].filter(Boolean).join("\n");
        if (streamFiles) appendFileSync(streamFiles.stderr, `\n${diagnostic}\n`);
      }
      if (!streamFiles && !failedPreflight) {
        const diagnosis = execFormatDiagnosis(includingBrowser, command, options);
        if (diagnosis) includingBrowser.diagnosis = [includingBrowser.diagnosis, diagnosis].filter(Boolean).join("\n");
        delete includingBrowser.execTrace;
      }
      const cause = includingBrowser.exitCode !== 0 && pnpmLauncherCause(pnpm, includingBrowser.diagnosis ?? "");
      if (cause) {
        includingBrowser.diagnosis += `\n${cause}`;
        if (streamFiles) appendFileSync(streamFiles.stderr, `\n${cause}\n`);
      }
      if (!failedPreflight && lane.isolateControlPorts && includingBrowser.exitCode !== 0 &&
          /unshare:|no free app\/api port pair|cannot find device|operation not permitted/i.test((includingBrowser.stderrTail + "\n" + includingBrowser.stdoutTail))) {
        includingBrowser.diagnosis = "CLOUD_PORT_RANGE_UNAVAILABLE: isolated control port pairs unavailable; use the remote heavy slot";
      }
      if (rootSetup) { provision(root, actor); provision(home, actor); }
      if (lane.prerequisite && includingBrowser.exitCode !== 0) prerequisiteFailure = lane.name;
      return { name: lane.name, ...(clean ? scrubCiOutcome(includingBrowser, clean) : includingBrowser), runtime: { uid: rootSetup ? 0 : actor.uid, ports: [ports.first, ports.last] } };
    };
    // Each lane reports its own wall time as it ends, so a run cut off by a host limit still shows where the time went.
    return lanes.map((lane, index) => {
      const started = now();
      const streamFiles = streams ? { stdout: path.join(streams, `${index}.out`), stderr: path.join(streams, `${index}.err`) } : null;
      onLaneStart(lane, streamFiles);
      let result;
      try { result = runOne(lane, index, streamFiles); }
      catch (error) {
        const refused = error.code === "CLOUD_HOST_ARGV" && !lane.prerequisite;
        if (!lane.ciRuntime && !refused) throw error;
        const { file, job } = lane.ciRuntime ?? {};
        const route = /^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(file) && /^[\w-]+$/.test(job)
          ? `; use GitHub Actions workflow ${file}, job ${job}` : "";
        let clean = redactSecrets;
        try { clean = runtimeRedactor(readCiRuntime(root, lane, workflowSuiteSteps)); } catch { /* No committed env to apply. */ }
        // One refused command never costs the other lanes their run.
        result = skipped(lane.name, lane.ciRuntime ? `${CI_ROUTE}: ${clean(error.message)}${route}` : error.message);
        if (streamFiles && Object.values(streamFiles).every(file => existsSync(file))) result.streamFiles = streamFiles;
      }
      const elapsed = (now() - started) / 1000;
      if (streamFiles || lane.ciRuntime) result.seconds = Math.round(elapsed);
      onLane(result, elapsed);
      return result;
    });
  } finally {
    for (const ports of reserved) ports.release();
  }
}

/** Bind a retained private stream without loading its entire contents into memory. */
function streamReceipt(file) {
  const fd = openSync(file,"r"), hash = createHash("sha256"), chunk = Buffer.alloc(64*1024);
  let bytes = 0;
  try {
    for (let size; (size = readSync(fd,chunk,0,chunk.length,null)) !== 0;) {
      hash.update(chunk.subarray(0,size));
      bytes += size;
    }
    return {file,bytes,sha256:hash.digest("hex")};
  } finally { closeSync(fd); }
}

/** The compact pointer the agent reads to the private lane directory: never full streams, under 400 characters. */
export const hostLanesLine = (directory, count) => "CLOUD_HOST_LANES " + JSON.stringify({directory,count});

function ciStreamTail(fd, clean) {
  const tail = readTail(fd);
  // A clipped first line could start inside a credential. Emit only whole records.
  return clean(fstatSync(fd).size > 4096 ? tail.slice(tail.indexOf("\n") < 0 ? tail.length : tail.indexOf("\n") + 1) : tail);
}

/** Copy a private CI stream for publication while bounding oversized records and preserving complete UTF-8 lines. */
function copyCiStream(source, target, clean) {
  const fd = openSync(source, "r");
  try {
    const out = openSync(target, "wx", 0o600);
    try {
      const chunk = Buffer.alloc(64 * 1024);
      let pending = Buffer.alloc(0), oversize = false;
      for (let count; (count = readSync(fd, chunk, 0, chunk.length, null)) > 0;) {
        let at = 0;
        while (at < count) {
          const newline = chunk.subarray(at, count).indexOf(10);
          const end = newline < 0 ? count : at + newline;
          if (!oversize && pending.length + end - at <= 1024 * 1024) pending = Buffer.concat([pending, chunk.subarray(at, end)]);
          else oversize = true;
          if (newline >= 0) {
            writeSync(out, (oversize ? "[oversized CI output redacted]" : clean(pending.toString("utf8"))) + "\n");
            pending = Buffer.alloc(0);
            oversize = false;
          }
          at = newline < 0 ? count : end + 1;
        }
      }
      if (oversize || pending.length) writeSync(out, oversize ? "[oversized CI output redacted]" : clean(pending.toString("utf8")));
    } finally { closeSync(out); }
  } finally { closeSync(fd); }
}

/** Keep full per-lane evidence in a new private directory under `root`, outside the checkout, and return it. */
export function writeHostLaneFiles(root, lanes, redactorForLane = () => null) {
  const directory = mkdtempSync(path.join(root,"vibe-lane-results-"));
  try {
    for (const [index,lane] of lanes.entries()) {
      let saved = lane;
      if (lane.streamFiles) {
        const clean = redactorForLane(lane.name);
        const streamFiles = {}, privateStreams = {};
        for (const channel of ["stdout","stderr"]) {
          const target = path.join(directory,index+"."+channel);
          if (clean) copyCiStream(lane.streamFiles[channel], target, clean);
          else copyFileSync(lane.streamFiles[channel], target);
          streamFiles[channel] = target;
          privateStreams[channel] = streamReceipt(target);
        }
        saved = {...lane,streamFiles,privateStreams};
        if (lane.exitCode === null) {
          for (const channel of ["stdout", "stderr"]) {
            const fd = openSync(streamFiles[channel], "r");
            try { saved[channel + "Tail"] = redactSecrets(readTail(fd)); } finally { closeSync(fd); }
          }
        }
      }
      // A skipped command and a failed browser preflight produced no validation process streams.
      // Keep the preflight output in the private metadata, separate from the two empty lane files.
      if (!lane.streamFiles && (lane.exitCode === null && lane.notRun || lane.exitCode !== 0 &&
          (lane.diagnosis === "Chromium preflight failed" || lane.diagnosis?.startsWith(E2E_IDENTITY_MISSING)))) {
        for (const channel of ["stdout","stderr"]) writeFileSync(path.join(directory,index+"."+channel),"",{flag:"wx",mode:0o600});
      }
      for (const [position, report] of WEB_REPORT_FILES.entries()) {
        if (lane.reports?.[report]) copyFileSync(lane.reports[report], path.join(directory, `${index}.playwright-${position}.json`));
      }
      writeFileSync(path.join(directory,index+".json"),JSON.stringify(saved),{flag:"wx",mode:0o600});
    }
    return directory;
  } catch (error) {
    rmSync(directory,{recursive:true,force:true});
    throw error;
  }
}

const REPORTER_FILE = /^[a-z0-9-]+\.mjs$/;
const TOOL_ROOT = /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/;

/**
 * The writer's outcome identity, built from the plan the runner already holds. The plan carries only the plain fields
 * the lanes do not give: a long opaque copy of them was mis-transcribed by the cloud agent (cse_01H58iad1kG6cfaiG3mSZnoM
 * cut the plan's last brace). Its shape is outcomeSpec's in cloud-outcome-instruction.mjs, which the host runner does not import; a test holds the two equal.
 */
export function hostOutcomeSpec(plan, contract) {
  const { key, repository, probe, frozen, artifact, streamMarkers } = plan.reporter;
  const identity = Object.fromEntries(plan.lanes.flatMap((lane, index) => {
    const keys = hostE2eIdentityKeys(lane, contract);
    return keys.length ? [[index, keys]] : [];
  }));
  return { key, commit: plan.commit, repository, names: plan.lanes.map((lane) => lane.name), combined: [], probe, frozen, artifact, ...(streamMarkers ? { streamMarkers } : {}),
    ...(Object.keys(identity).length ? { identity } : {}) };
}

/**
 * Run the shipped outcome reporter from the exact tool commit on this run's lane directory, so the machine record or
 * the result-branch push never depends on a later agent step.
 */
export function runHostReporter(checkout, plan, laneDirectory, run = spawnSync, contract) {
  const reporter = plan?.reporter;
  if (!/^[a-f0-9]{40}$/.test(reporter?.tool ?? "") || !TOOL_ROOT.test(reporter.root ?? "") || !/^[a-f0-9]{64}$/.test(reporter.key ?? "")
    || !Array.isArray(reporter.files) || !reporter.files.includes("cloud-outcome-writer.mjs") || !reporter.files.every((name) => REPORTER_FILE.test(name))) {
    throw new Error("the host plan names no valid shipped reporter");
  }
  const spec = Buffer.from(JSON.stringify(hostOutcomeSpec(plan, contract))).toString("base64url");
  const directory = mkdtempSync(path.join(checkout, ".git", "vibe-outcomes-host-"));
  try {
    for (const name of reporter.files) {
      const shown = run("git", ["show", `${reporter.tool}:${reporter.root}/lib/vibe/scripts/${name}`],
        { cwd: checkout, encoding: "utf8", stdio: [NO_INPUT, "pipe", "pipe"], maxBuffer: 8 * 1024 * 1024 });
      if (shown.status !== 0) throw new Error(`cannot read reporter file ${name} at the tool commit`);
      writeFileSync(path.join(directory, name), shown.stdout, { mode: 0o600 });
    }
    return processResult(run(process.execPath, [path.join(directory, "cloud-outcome-writer.mjs"), spec, laneDirectory],
      { cwd: checkout, encoding: "utf8", stdio: [NO_INPUT, "pipe", "pipe"], timeout: plan.batches ? 5 * 60_000 : HOST_TIMEOUT, maxBuffer: 8 * 1024 * 1024 }));
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

/**
 * The runner's result lines in print order. The reporter's line comes first: the condensed run log keeps only the
 * start of a tool result (about 400 characters), and a record printed after the lane pointer was cut off there
 * (cse_01H58iafQptsijuz7pcNbKBp), so the import found no machine evidence.
 */
export function hostResultLines(laneDirectory, count, report = null) {
  return [
    ...(report?.stdoutTail.trim() ? [{ line: report.stdoutTail.trim() }] : []),
    ...(report && report.exitCode !== 0 ? [{ line: `CLOUD_HOST_REPORTER_FAILED ${report.exitCode}: ${report.stderrTail.trim().slice(-400)}`, error: true }] : []),
    { line: hostLanesLine(laneDirectory, count) },
  ];
}

/** Write an output snapshot if needed, then publish the exit marker after the output is ready. */
export function writeHostRunFiles(runner, output, exitCode) {
  if (output !== undefined) writeFileSync(runner + ".out", output, { mode: 0o600 });
  writeFileSync(runner + ".exit", `${exitCode}\n`, { mode: 0o600 });
}

/** Exercise the actual cloud image using fixed files and commands before its capability receipt becomes eligible. */
export function probeCloudHostRuntime(directory, checkout = process.cwd(), run = execFile) {
  const sandbox = mkdtempSync(path.join(os.tmpdir(), "vibe-runtime-"));
  const actor = validationHostActor();
  const runtime = { workspace: false, nonRoot: false, ports: false, chromium: false, gitUtc: false };
  const details = {};
  const measure = (name, step, binary, args, options) => details[name] = { ...run(binary, args, options), step };
  let nodeMajor = null;
  try {
    const marker = path.join(sandbox, "restricted");
    const child = path.join(sandbox, "probe.cjs");
    writeFileSync(marker, "probe", { mode: 0 });
    writeFileSync(child, `const fs = require("node:fs"); let denied = false; try { fs.readFileSync(process.argv[2]); } catch (error) { denied = error.code === "EACCES"; } process.exit(process.getuid() > 0 && denied ? 0 : 1);\n`);
    if (process.getuid() === 0) ownTree(sandbox, actor);
    const environment = cloudHostEnvironment(process.env, sandbox, path.join(sandbox, "control"));
    const options = { cwd: sandbox, env: environment, ...actor, timeout: 120_000 };
    // Probe the same actor and default PATH as an ordinary lane. The runner itself may use a different Node.
    measure("nonRoot", "node probe.cjs (actor UID and file permissions)", "node", [child, marker], options);
    runtime.nonRoot = details.nonRoot.exitCode === 0;
    const node = measure("node", "node --version (lane actor)", "node", ["--version"], options);
    const version = node.exitCode === 0 && /^v(\d+)\.\d+\.\d+/.exec(node.stdoutTail.trim());
    if (version) nodeMajor = Number(version[1]);
    const [binary, argv] = inControlNamespace("node", ["-e", `const net = require('node:net');
      const server = net.createServer();
      server.on('error', error => { console.error('${CONTROL_BIND_FAILED}:', error.message); process.exitCode = 1; });
      server.listen(0, '127.0.0.1', () => server.close());`]);
    const namespace = measure("controlNamespace", [binary, ...argv.slice(0, argv.indexOf("--"))].join(" "), binary, argv, options);
    const namespaceError = (namespace.stderrTail ?? "").trimEnd();
    if (namespaceError.includes(CONTROL_PYTHON_MISSING)) namespace.step = "command -v python3 (inside unshare)";
    else if (namespaceError.includes(CONTROL_PYTHON_FAILED)) namespace.step = "python3 loopback fallback (inside unshare)";
    else if (/^setpriv:/m.test(namespaceError)) namespace.step = "setpriv (inside unshare)";
    else if (namespaceError.includes(CONTROL_BIND_FAILED)) namespace.step = "node bind to 127.0.0.1 (inside unshare)";
    runtime.controlNamespace = runtime.nonRoot && details.controlNamespace.exitCode === 0;
    runtime.controlPortPairs = false;
    if (runtime.controlNamespace) {
      const [pairBinary, pairArgv] = inControlNamespace("node", ["-e", CONTROL_PAIR_PROBE]);
      const pair = measure("controlPortPairs", "bind adjacent dual-stack ports in 3200-3999 (inside unshare)", pairBinary, pairArgv, options);
      runtime.controlPortPairs = pair.exitCode === 0;
    }
    const leases = [];
    try {
      for (let index = 0; index < 10; index++) leases.push(reserveCloudPorts(path.join(directory, "capability-ports")));
      runtime.ports = leases.every((lease, index) => index === 0 || lease.first > leases[index - 1].last);
      if (!runtime.ports) details.ports = { step: "reserveCloudPorts", exitCode: null, diagnosis: "port reservations overlapped" };
    } catch (error) {
      details.ports = { step: "reserveCloudPorts", exitCode: null, diagnosis: error.message };
    } finally { for (const lease of leases) lease.release(); }
    const sample = path.join(sandbox, "packages/check");
    mkdirSync(sample, { recursive: true });
    writeFileSync(path.join(sandbox, "pnpm-workspace.yaml"), 'packages:\n  - "packages/*"\n');
    writeFileSync(path.join(sandbox, "package.json"), '{"name":"vibe-runtime-proof","private":true}');
    writeFileSync(path.join(sample, "package.json"), '{"name":"vibe-runtime-workspace","scripts":{"build":"node build.cjs"}}');
    writeFileSync(path.join(sample, "build.cjs"), 'require("node:fs").writeFileSync("dist.js", "workspace build ran")');
    if (process.getuid() === 0) ownTree(sandbox, actor);
    measure("workspace", "pnpm --filter vibe-runtime-workspace build", "pnpm", ["--filter", "vibe-runtime-workspace", "build"], options);
    runtime.workspace = details.workspace.exitCode === 0 && existsSync(path.join(sample, "dist.js"));
    if (details.workspace.exitCode === 0 && !runtime.workspace) details.workspace.diagnosis = "build did not produce dist.js";
    // chromium1254 is the setup's browser revision alone; chromium is the actor's headless launch of it.
    measure("chromiumInstall", `test -x ${HEADLESS_SHELL}`, "test", ["-x", HEADLESS_SHELL], options);
    runtime.chromium1254 = details.chromiumInstall.exitCode === 0;
    if (runtime.chromium1254) {
      // Root fetches the pinned Playwright with the host's network settings, as root setup installs a lane's
      // dependencies; this probe's actor launch gets none of them and launches the installed copy offline, so the
      // measurement never rests on the registry. An actor `pnpm dlx` in this fresh home always needed the registry
      // (chromium false in cse_0197q288).
      const browser = path.join(sandbox, "browser");
      mkdirSync(browser);
      writeFileSync(path.join(browser, "package.json"), '{"name":"vibe-runtime-browser","private":true}');
      measure("chromiumFetch", `pnpm add --ignore-workspace playwright@${BROWSER_VERSION}`, "pnpm", ["add", "--ignore-workspace", "playwright@" + BROWSER_VERSION],
        { cwd: browser, env: rootSetupEnvironment(environment, process.env, browser), timeout: 120_000 });
      if (process.getuid() === 0) ownTree(sandbox, actor);
      if (details.chromiumFetch.exitCode === 0) {
        measure("chromiumLaunch", "pnpm exec playwright screenshot --browser=chromium", "pnpm", ["exec", "playwright", "screenshot", "--browser=chromium", "data:text/html,probe", path.join(sandbox, "probe.png")],
          { ...options, cwd: browser });
        runtime.chromium = details.chromiumLaunch.exitCode === 0;
      }
    }
    measure("gitUtc", "git log -1 --format=%ad --date=iso-strict-local", "git", ["log", "-1", "--format=%ad", "--date=iso-strict-local"], { cwd: checkout, env: environment });
    try { runtime.gitUtc = details.gitUtc.exitCode === 0 && Boolean(canonicalGitTimestamp(details.gitUtc.stdoutTail.trim())); }
    catch { details.gitUtc.diagnosis = "git log did not emit a valid UTC timestamp"; }
    return { nodeMajor, checks: runtime, details };
  } finally { rmSync(sandbox, { recursive: true }); }
}

/**
 * Separate prerequisite work (bootstrap and workspace preparation) from the requested lanes on the prepared checkout.
 */
export function hostPhaseLanes(plan, phase) {
  return plan.lanes.filter((lane) => (lane.prerequisite === true) === (phase === "setup"));
}

/** A Claude eval alone in its plan: its checkout stays the session's, so no code of the lane user ever writes in it. */
const onlySessionEval = (plan) => plan.lanes.length === 1 && isClaudeEvalCommand(plan.lanes[0].command);

/** Every lane's result in plan order; a failed setup lane leaves each requested lane not run, naming it. */
export function mergeHostPhases(plan, setupResults, runRequested) {
  const failed = setupResults.find((lane) => lane.exitCode !== 0);
  const detail = failed && plan.lanes.some(lane => lane.name === failed.name && lane.mutationSetup)
    ? failed.diagnosis || failed.notRun : "";
  const requested = failed
    ? hostPhaseLanes(plan, "lanes").map((lane) => skipped(lane.name, `prerequisite ${failed.name} failed${detail ? ": " + detail : ""}`))
    : runRequested();
  const byName = new Map([...setupResults, ...requested].map((lane) => [lane.name, lane]));
  return plan.lanes.map((lane) => byName.get(lane.name) ?? skipped(lane.name, "the runner has no result for this lane"));
}

/** One lane's wall time, printed and appended to the progress file as the lane ends. */
export const hostTimeLine = (result, seconds) =>
  "CLOUD_HOST_LANE_TIME " + JSON.stringify({ name: result.name, exitCode: result.exitCode ?? null, seconds: Math.round(seconds) });

/** Keep the reason for a failed or unstarted lane available even if the reporter stops. */
export function hostFailureLine(result) {
  if (result.exitCode === 0) return null;
  const errors = result.stderrTail?.split("\n").filter(line => !line.startsWith(PLAYWRIGHT_FILE)).join("\n");
  const tail = redactSecrets(errors?.trim() || result.stdoutTail?.trim() || "").slice(-220);
  const detail = [...new Set([result.notRun, result.diagnosis, tail]
    .filter(Boolean))].join(" ").replace(/[\x00-\x1f\x7f]+/g, " ");
  return "CLOUD_HOST_LANE_FAILED " + redactSecrets(`${result.name} (exit ${result.exitCode ?? "none"})${detail ? `: ${detail}` : ""}`).slice(0, 332);
}

/** Validate that runner phases cover each requested lane once, in order, on the prepared checkout. */
function batchPhases(plan) {
  const requested = plan.lanes.flatMap((lane, index) => lane.prerequisite ? [] : [index]);
  if (!/^[a-f0-9]{64}$/.test(plan.batchKey ?? "") || !Array.isArray(plan.batches) ||
      !plan.batches.every((batch) => Array.isArray(batch) && batch.length >= 1 && batch.length <= 2) ||
      JSON.stringify(plan.batches.flat()) !== JSON.stringify(requested)) throw new Error("invalid bounded lane batch plan");
  return plan.batches.map((_, index) => `lanes-${index}`);
}

function phaseSucceeded(runner, phase) {
  const file = `${runner}.${phase}.exit`;
  return existsSync(file) && readFileSync(file, "utf8").trim() === "0";
}

/**
 * Whether this process runs `moduleUrl` as its script. Under `node -e` the first argument is data, which the workflow
 * bootstrap passes and which is no path, so a module it imports must not resolve it (ENAMETOOLONG in its plan step).
 */
export function runsAsScript(moduleUrl, entry = process.argv[1]) {
  try { return Boolean(entry) && realpathSync(entry) === fileURLToPath(moduleUrl); } catch { return false; }
}

/** Bind setup to an exact repository root and reuse it for every later invocation. */
export function cloudHostCheckout(runner, plan, phase, cwd = process.cwd()) {
  const binding = runner + ".checkout";
  const candidates = phase === "setup" ? [cwd, path.dirname(runner)] : [readFileSync(binding, "utf8").trim()];
  let checkout;
  for (const candidate of candidates) {
    const root = execFile("git", ["rev-parse", "--show-toplevel"], { cwd: candidate });
    if (root.exitCode !== 0 || !root.stdoutTail.trim()) continue;
    const directory = realpathSync(root.stdoutTail.trim());
    if (phase !== "setup" && directory !== candidate) continue;
    const head = execFile("git", ["rev-parse", "HEAD"], { cwd: directory });
    if (head.exitCode === 0 && head.stdoutTail.trim() === plan.commit) {
      checkout = directory;
      break;
    }
  }
  if (!checkout) throw new Error("cloud host plan checkout differs from the exact validation commit");
  if (plan.provider === "codex") {
    const tree = execFile("git", ["rev-parse", "HEAD^{tree}"], { cwd: checkout });
    if (tree.exitCode !== 0 || !/^[a-f0-9]{40}$/.test(plan.tree ?? "") || tree.stdoutTail.trim() !== plan.tree) {
      throw new Error("cloud host plan checkout differs from the exact validation tree");
    }
  }
  if (phase === "setup") writeFileSync(binding, checkout + "\n", { mode: 0o600 });
  return checkout;
}

const HOST_PLAN_FILE = "--plan";

if (runsAsScript(import.meta.url)) {
  const runner = fileURLToPath(import.meta.url);
  const argument = process.argv[2];
  const batchCall = /^lanes-\d+$/.test(argument);
  const phase = batchCall || ["lanes", "report", "report-interrupted"].includes(argument) ? argument : "setup";
  const phaseFile = phase === "setup" || batchCall ? `${runner}.${phase}` : runner;
  let outputStarted = false;
  let writesExit = true;
  let cleanupAfterExit;
  const emit = (line, stream = process.stdout) => {
    if (writesExit) {
      writeFileSync(phaseFile + ".out", line + "\n", { flag: outputStarted ? "a" : "w", mode: 0o600 });
      outputStarted = true;
    }
    stream.write(line + "\n");
  };
  try {
    const planFile = argument === HOST_PLAN_FILE && process.argv.length === 4 ? process.argv[3] : null;
    if (process.platform !== "linux" ||
        (!planFile && (process.argv.length !== 3 || argument === HOST_PLAN_FILE))) {
      throw new Error("run the exact checked Cloud validation host plan on cloud Linux");
    }
    if (phase !== "setup" && !existsSync(runner + ".plan.json")) throw new Error("run the setup call with the plan before the lanes call");
    const planText = phase === "setup" && !planFile ? argument : readFileSync(planFile ?? runner + ".plan.json", "utf8");
    const plan = JSON.parse(planText);
    const managedWeb = plan.lanes.some((lane) => lane.container === true);
    if (managedWeb || plan.batches || batchCall || phase === "report" || phase === "report-interrupted" || existsSync(runner + ".setup.started")) writesExit = false;
    const phases = plan.batches ? batchPhases(plan) : null;
    if ((!phases && (batchCall || phase === "report")) || (phases && phase === "lanes")) throw new Error("use the lane phases named in the host plan");
    if (phase === "report-interrupted" && !managedWeb && !phases) throw new Error("report-interrupted requires a checkpointed plan");
    const lifecycle = !writesExit ? await import("./cloud-host-lifecycle.mjs") : null;
    if (phase === "setup") {
      if (lifecycle) lifecycle.claimManagedPhase(runner, phase);
      writesExit = true;
      writeFileSync(runner + ".plan.json", planText, { mode: 0o600 });
    }
    const codex = plan.provider === "codex";
    if (!codex && process.env.CLAUDE_CODE_REMOTE !== "true") {
      throw new Error("run the exact checked Cloud validation host plan on Claude cloud Linux");
    }
    const checkout = cloudHostCheckout(runner, plan, phase);
    const directory = path.join(os.tmpdir(), "vibe-validation-" + createHash("sha256").update(JSON.stringify(plan)).digest("hex").slice(0, 16));
    const target = path.join(directory, "checkout");
    const ports = path.join(os.tmpdir(), "vibe-cloud-validation-ports");
    const recipeFile = runner + ".provider.json";
    const contract = existsSync(recipeFile) ? JSON.parse(readFileSync(recipeFile, "utf8")) : null;
    const onLane = (result, seconds) => {
      const failure = hostFailureLine(result);
      if (failure) {
        appendFileSync(runner + ".progress", failure + "\n");
        emit(failure, process.stderr);
      }
      const line = hostTimeLine(result, seconds);
      appendFileSync(runner + ".progress", line + "\n");
      emit(line);
    };
    const onWarning = (warning) => emit(HOST_SETUP_WARNING + " " + JSON.stringify(warning));
    const deadline = phases ? Date.now() + lifecycle.HOST_BATCH_MS : Infinity;
    const setupResults = path.join(directory, "setup-results.json");
    if (phase === "setup") {
      rmSync(directory, { recursive: true, force: true });
      try { mkdirSync(directory, { mode: 0o711 }); }
      catch (error) { throw new Error(`CLOUD_HOST_SETUP_UNAVAILABLE: cannot create ${directory} (${error.code ?? "mkdir failed"})`); }
      try {
        prepareLaneCheckout(plan, checkout, directory);
        const setupLanes = hostPhaseLanes(plan, "setup");
        const probeOnly = codex && plan.lanes.every(lane => lane.capabilityProbe);
        const results = onlySessionEval(plan) ? [] : runCloudHostPlan({ checkout: target, directory, lanes: setupLanes, leaseDirectory: ports, contract,
          onLane, onWarning, install: plan.install, deadline, startServices: !probeOnly, provisioned: probeOnly, privateTemp: codex });
        writeFileSync(setupResults, JSON.stringify(results), { mode: 0o600 });
        emit("CLOUD_HOST_SETUP_DONE " + JSON.stringify({ lanes: results.length, failed: results.filter((lane) => lane.exitCode !== 0).map((lane) => lane.name) }));
      } catch (error) { rmSync(directory, { recursive: true, force: true }); throw error; }
    } else {
      if (!existsSync(setupResults)) throw new Error("the setup call did not finish; read its output");
      const setup = JSON.parse(readFileSync(setupResults, "utf8"));
      const container = managedWeb && (batchCall || phase === "lanes") ? await import("./cloud-validation-container.mjs") : null;
      const ciRuntime = plan.lanes.some(lane => lane.ciRuntime);
      const workflowSuiteSteps = ciRuntime ? (await import("./workflow-lane-definitions.mjs")).workflowSuiteSteps : null;
      const ciContainer = ciRuntime ? await import("./cloud-validation-container.mjs") : null;
      const runRequested = (lanes, callbacks = {}) => runCloudHostPlan({ checkout: target, directory, lanes,
        leaseDirectory: ports, contract, provisioned: true, deadline, startServices: !phases && !onlySessionEval(plan), workflowSuiteSteps,
        privateTemp: codex, session: { checkout, plan },
        residentProbe: codex ? fileURLToPath(new URL("./cloud-resident-probe.mjs", import.meta.url)) : null,
        ...(ciContainer ? { startDocker: () => ciContainer.dockerStartCommand(contract?.data?.recipes?.cloudValidation) } : {}),
        onLane, onWarning, containerCommand: container?.managedWebContainerCommand, containerResult: lifecycle?.containerLaneResult, ...callbacks });
      if (batchCall) {
        const index = phases.indexOf(phase);
        if (index < 0 || !["setup", ...phases.slice(0, index)].every((name) => phaseSucceeded(runner, name))) {
          throw new Error("wait for the previous host phase to finish successfully before starting this batch");
        }
        lifecycle.claimManagedPhase(runner, phase);
        writesExit = true;
        const positions = new Map(plan.batches[index].map((position) => [plan.lanes[position].name, position]));
        if (setup.every(({ exitCode }) => exitCode === 0)) runRequested(plan.batches[index].map((position) => plan.lanes[position]), {
          onLaneStart: ({ name }, streams) => lifecycle.recordManagedLaneStart(directory, name, streams),
          onLane(result, elapsed) {
            if (positions.has(result.name)) {
              const checkpoint = { ...result, seconds: Math.round(elapsed) };
              lifecycle.recordManagedLaneEnd(directory, checkpoint);
              const line = lifecycle.hostLaneProgress(plan.batchKey, positions.get(result.name), checkpoint);
              appendFileSync(runner + ".progress", line + "\n");
              emit(line);
            }
            onLane(result, elapsed);
          },
        });
      } else {
        if (phase === "report-interrupted") lifecycle.claimInterruptedReport(runner, undefined, phases ?? undefined);
        else if (phases && !phases.every((name) => phaseSucceeded(runner, name))) throw new Error("wait for every lane batch before reporting");
        else if (lifecycle) lifecycle.claimManagedPhase(runner, phase);
        writesExit = true;
        const requested = hostPhaseLanes(plan, "lanes");
        const requestedNames = new Set(requested.map(({ name }) => name));
        const lanes = mergeHostPhases(plan, setup, () => (phases || phase === "report-interrupted")
          ? lifecycle.interruptedManagedLanes(directory, requested, [])
          : runRequested(requested, {
            onLaneStart: lifecycle ? (lane, streams) => lifecycle.recordManagedLaneStart(directory, lane.name, streams) : undefined,
            onLane: (result, seconds) => { if (requestedNames.has(result.name)) lifecycle?.recordManagedLaneEnd(directory, result); onLane(result, seconds); },
          }));
        if (phase !== "report-interrupted" && plan.legacyPath && lanes.every(lane => lane.exitCode === 0)) {
          copyLegacyResult({ checkout, target, file: plan.legacyPath,
            actor: onlySessionEval(plan) ? {} : validationHostActor() });
        }
        const planned = new Map(plan.lanes.map(lane => [lane.name, lane]));
        const laneDirectory = writeHostLaneFiles(os.tmpdir(), lanes, name => {
          const lane = planned.get(name);
          if (lane?.container) {
            const identity = e2eIdentityEnvironment(hostE2eIdentityKeys(lane, contract));
            return Object.keys(identity).length ? declaredIdentityRedactor(identity) : null;
          }
          if (!lane?.ciRuntime) return null;
          try { return runtimeRedactor(readCiRuntime(target, lane, workflowSuiteSteps)); }
          catch { return () => "[CI output redacted because its committed environment is unavailable]"; }
        });
        const report = plan.reporter ? runHostReporter(checkout, plan, laneDirectory, spawnSync, contract) : null;
        for (const { line, error } of hostResultLines(laneDirectory, lanes.length, report)) emit(line, error ? process.stderr : process.stdout);
        if (report && (report.exitCode !== 0 || !/^VIBE_(?:OUTCOMES_V1|OUTCOME_ARTIFACT) \S+/m.test(report.stdoutTail))) {
          process.exitCode = 1;
          if (report.exitCode === 0) emit("CLOUD_HOST_REPORTER_FAILED: no machine publication record", process.stderr);
        }
        cleanupAfterExit = directory;
      }
    }
  } catch (error) {
    let detail = error.message;
    const failure = runner + ".first-error";
    if (detail === "the managed lanes runner never started") {
      try { detail = readFileSync(failure, "utf8").trim() || detail; } catch { /* No earlier phase error. */ }
    } else if (existsSync(runner + ".plan.json")) {
      try { writeFileSync(failure, redactSecrets(detail) + "\n", { flag: "wx", mode: 0o600 }); }
      catch { /* Keep the first error, or report this one if it cannot be saved. */ }
    }
    emit(`CLOUD_HOST_UNAVAILABLE: ${detail}`, process.stderr);
    process.exitCode = 78;
  } finally {
    if (writesExit) writeHostRunFiles(phaseFile, outputStarted ? undefined : "", process.exitCode ?? 0);
    if (cleanupAfterExit) rmSync(cleanupAfterExit, { recursive: true, force: true });
  }
}
