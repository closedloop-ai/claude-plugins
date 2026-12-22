import { spawnSync } from "node:child_process";
import { accessSync, constants, opendirSync, readFileSync, realpathSync, statSync, writeSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { redactSecrets } from "../../../plugins/vibe/lib/vibe/scripts/secret-redaction.mjs";
import { claudeEvalSearchPath } from "./eval-claude-isolation.ts";

const SCAN_TIME_MS = 10_000;
const SCAN_ENTRY_LIMIT = 400_000;
const PRUNED = new Set(["/proc", "/sys", "/dev"]);
const BINARIES = ["bwrap", "socat", "rg", "unshare", "claude"];
const SYSTEM_DIRS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin", "/usr/local/bin", "/usr/local/sbin"];

function stat(path) {
  try { return statSync(path); }
  catch { return null; }
}

function canAccess(path, mode) {
  try { accessSync(path, mode); return true; }
  catch { return false; }
}

function scan() {
  const deadline = Date.now() + SCAN_TIME_MS;
  const queue = ["/"];
  const counts = { bwrap: 0, socat: 0, executableBwrap: 0, executableSocat: 0, seccompCandidates: 0 };
  const locations = { bwrap: [], socat: [] };
  let entries = 0;
  let denied = 0;
  let skipped = 0;
  const withinBudget = () => Date.now() < deadline && entries < SCAN_ENTRY_LIMIT;
  const report = (complete) =>
    writeSync(1, JSON.stringify({ counts, locations, entries, denied, skipped, complete }) + "\n");
  report(false);
  while (queue.length && withinBudget()) {
    const directory = queue.pop();
    let reader;
    try {
      // Do not list directories where the lane cannot both read and traverse.
      accessSync(directory, constants.R_OK | constants.X_OK);
      reader = opendirSync(directory);
      let entry;
      while (withinBudget() && (entry = reader.readSync()) !== null) {
        entries++;
        const path = join(directory, entry.name);
        if (entry.isDirectory() && !PRUNED.has(path)) queue.push(path);
        if (entry.isFile() || entry.isSymbolicLink()) {
          if (entry.name === "bwrap" || entry.name === "socat") {
            counts[entry.name]++;
            const matches = locations[entry.name];
            if (matches.length < 6) {
              const safe = redactSecrets(path);
              matches.push(safe.length > 512 ? safe.slice(0, 511) + "…" : safe);
            }
            if (stat(path)?.isFile() && canAccess(path, constants.X_OK)) {
              counts[entry.name === "bwrap" ? "executableBwrap" : "executableSocat"]++;
            }
          }
          if (/^(?:apply-seccomp(?:[.-][a-z0-9_-]+)?|(?:seccomp|seccomp-filter|unix-block)\.(?:bpf|bin))$/i.test(entry.name)) {
            counts.seccompCandidates++;
          }
        }
        if (entries % 20_000 === 0) report(false);
      }
    } catch (error) {
      if (error?.code === "EACCES" || error?.code === "EPERM") denied++;
      else skipped++;
    } finally {
      reader?.closeSync();
    }
  }
  report(queue.length === 0 && withinBudget() && skipped === 0);
}

function scanLane() {
  const result = spawnSync(process.execPath, ["--experimental-strip-types", fileURLToPath(import.meta.url), "--scan"],
    { env: {}, encoding: "utf8", timeout: SCAN_TIME_MS + 2_000, killSignal: "SIGKILL", maxBuffer: 256_000 });
  // The child sends periodic numeric snapshots so timeout can still report partial observations.
  const last = (result.stdout ?? "").split("\n").filter(Boolean).at(-1);
  try { return JSON.parse(last); }
  catch { return { counts: null, locations: null, entries: null, denied: null, skipped: null, complete: false }; }
}

function pathIndex(entries, name) {
  const index = entries.findIndex((directory) => {
    const path = resolve(directory || ".", name);
    return stat(path)?.isFile() && canAccess(path, constants.X_OK);
  });
  return index === -1 ? null : index;
}

/** Run only fixed system commands whose resolved executable and ancestry are root-owned. */
function trustedExecutable(name) {
  for (const directory of SYSTEM_DIRS) {
    try {
      const path = realpathSync(join(directory, name));
      if (!SYSTEM_DIRS.some((root) => dirname(path) === root) || !stat(path)?.isFile() ||
          !canAccess(path, constants.X_OK)) continue;
      const ancestry = [];
      for (let entry = path; entry !== sep; entry = dirname(entry)) ancestry.push(entry);
      if (ancestry.every((entry) => {
        const info = stat(entry);
        return info?.uid === 0 && (info.mode & 0o022) === 0;
      })) return path;
    } catch { /* Missing, inaccessible, or untrusted system command. */ }
  }
  return null;
}

function probe(binary, args) {
  const executable = trustedExecutable(binary);
  if (!executable) return { status: null, signal: null, error: "system-binary-unavailable", stdout: "" };
  const result = spawnSync(executable, args,
    { env: { LC_ALL: "C" }, encoding: "utf8", timeout: 2_000, maxBuffer: 16_000, killSignal: "SIGKILL" });
  const error = result.error?.code === "ETIMEDOUT" ? "timeout" : result.status === 0 ? null :
    /permission denied|operation not permitted/i.test(result.stderr ?? "") ? "permission-denied" : "probe-failed";
  return { status: result.status, signal: result.signal, error, stdout: result.stdout ?? "" };
}

function version(name) {
  const { stdout, ...status } = probe(name, [name === "socat" ? "-V" : "--version"]);
  const version = status.status === 0 ? stdout.match(/\b\d+(?:\.\d+){1,3}\b/)?.[0] ?? null : null;
  return { ...status, version };
}

function readSystem(path) {
  try { return readFileSync(path, "utf8"); }
  catch { return ""; }
}

function numericField(path) {
  const value = readSystem(path).trim();
  return /^\d{1,12}$/.test(value) ? Number(value) : null;
}

function sandboxPreflight() {
  const inherited = process.env.PATH?.split(delimiter) ?? [];
  let filtered;
  try { filtered = claudeEvalSearchPath(process.env.PATH).split(delimiter); }
  catch { filtered = []; }
  const path = inherited.map((directory, index) => {
    const actual = resolve(directory || ".");
    const info = stat(actual);
    return { index, directory, ownerUid: info?.uid ?? null,
      mode: info ? (info.mode & 0o7777).toString(8).padStart(4, "0") : null,
      readable: Boolean(info?.isDirectory() && canAccess(actual, constants.R_OK)),
      searchable: Boolean(info?.isDirectory() && canAccess(actual, constants.X_OK)),
      retained: isAbsolute(directory) && filtered.includes(directory) };
  });
  const distro = readSystem("/etc/os-release");
  const release = (key) => distro.match(new RegExp(`^${key}="?([a-zA-Z0-9._-]{1,40})"?$`, "m"))?.[1] ?? null;
  const packages = ["bubblewrap", "socat", "ripgrep", "util-linux"];
  const packageProbe = probe("dpkg-query", ["-W", "-f=${binary:Package}\t${db:Status-Status}\n", ...packages]);
  const installed = new Set(packageProbe.stdout.split("\n").flatMap((line) => {
    const [name, status] = line.split("\t");
    return status === "installed" ? [name.split(":")[0]] : [];
  }));
  const { stdout: _usernsOutput, ...userNamespace } =
    probe("unshare", ["--user", "--map-root-user", "--", "/bin/true"]);
  const { stdout: _bubblewrapOutput, ...bubblewrap } =
    probe("bwrap", ["--unshare-user", "--unshare-pid", "--ro-bind", "/", "/", "--proc", "/proc", "--", "/bin/true"]);
  const status = readSystem("/proc/self/status");
  const kernelStatus = (key) => Number(status.match(new RegExp(`^${key}:\\s*(\\d+)$`, "m"))?.[1] ?? NaN);
  const appArmor = readSystem("/sys/module/apparmor/parameters/enabled").trim();
  return {
    uid: process.getuid?.() ?? null,
    platform: process.platform,
    architecture: process.arch,
    distro: { id: release("ID"), versionId: release("VERSION_ID") },
    prerequisites: "Linux Claude Bash sandbox requires usable bubblewrap, socat, ripgrep and seccomp support",
    runtimeCheck: "Claude was not launched. These checks cannot establish its sandbox or judge outcome.",
    path,
    filteredPathUsable: filtered.length > 0,
    executableLookup: Object.fromEntries(BINARIES.map((name) =>
      [name, { inheritedIndex: pathIndex(inherited, name), filteredIndex: pathIndex(filtered, name) }])),
    versions: Object.fromEntries(BINARIES.filter((name) => name !== "claude").map((name) => [name, version(name)])),
    distroPackages: packageProbe.status !== 0 && packageProbe.status !== 1 ? null :
      Object.fromEntries(packages.map((name) => [name, installed.has(name)])),
    filesystemScan: scanLane(),
    kernel: {
      seccompMode: kernelStatus("Seccomp"),
      seccompFilters: kernelStatus("Seccomp_filters"),
      noNewPrivileges: kernelStatus("NoNewPrivs"),
      unprivilegedUsernsClone: numericField("/proc/sys/kernel/unprivileged_userns_clone"),
      maxUserNamespaces: numericField("/proc/sys/user/max_user_namespaces"),
      appArmorEnabled: appArmor === "Y" ? 1 : appArmor === "N" ? 0 : null,
      appArmorRestrictsUserNamespaces: numericField("/proc/sys/kernel/apparmor_restrict_unprivileged_userns"),
    },
    userNamespace,
    bubblewrap,
  };
}

if (process.argv[2] === "--scan") scan();
else process.stdout.write(JSON.stringify(sandboxPreflight(),
  (_key, value) => typeof value === "string" ? redactSecrets(value) : value) + "\n");
