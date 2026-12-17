import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { fileURLToPath } from "node:url";
import { redactSecrets } from "./cloud-redaction.mjs";

export const residentProbeScript = fileURLToPath(import.meta.url);

function probe(command, args, timeout = 10_000) {
  const result = spawnSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout });
  return { ok: result.status === 0, text: (result.stdout || result.stderr || result.error?.message || "").trim() };
}

/** Start and clean up only this probe's database. Exercise schema changes and queries inside the container. */
async function postgres() {
  const name = "vibe-probe-" + randomUUID();
  const docker = (args, timeout) => probe("docker", args, timeout);
  try {
    const start = docker(["run", "--detach", "--rm", "--name", name, "--env", "POSTGRES_PASSWORD=probe", "postgres:16"], 85_000);
    if (!start.ok) return { start: false, migrate: false, query: false, error: start.text };
    // A Unix socket can appear while initdb's temporary server is running. Wait for the final TCP listener.
    let ready = false;
    for (let i = 0; i < 20 && !ready; i++) {
      ready = docker(["exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"], 3_000).ok;
      if (!ready) await new Promise(resolve => setTimeout(resolve, 500));
    }
    if (!ready) return { start: false, migrate: false, query: false, error: "Postgres 16 container did not become ready" };
    const sql = (query) => docker(["exec", name, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-Atc", query], 10_000);
    const migrate = sql("CREATE TABLE vibe_probe (id integer PRIMARY KEY); INSERT INTO vibe_probe VALUES (1)");
    if (!migrate.ok) return { start: true, migrate: false, query: false, error: migrate.text };
    const query = sql("SELECT id FROM vibe_probe");
    return { start: true, migrate: true, query: query.ok && query.text === "1", error: query.ok ? "" : query.text };
  } finally {
    docker(["rm", "--force", name]);
  }
}

function installed(name) {
  return probe("dpkg-query", ["-W", "-f=${Status}", name]).text === "install ok installed";
}

/** Measure the resident environment without provisioning it or starting a second Docker daemon. */
async function main() {
  const commit = probe("git", ["rev-parse", "HEAD"]).text;
  const node = process.versions.node;
  const node22 = ["/opt/node22-dist/bin/node", "/opt/node22/bin/node", "/workspace/.onboarding-tools/node22/bin/node", "node22"]
    .map(command => probe(command, ["--version"]).text).find(version => /^v22\./.test(version));
  const pnpm = probe("pnpm", ["--version"]);
  const corepack = probe("corepack", ["--version"]);
  const python = probe("uv", ["python", "find", "--no-project", "3.13"]);
  const uv = probe("uv", ["--version"]);
  const zsh = probe("zsh", ["--version"]).ok;
  const docker = probe("docker", ["info", "--format", "{{.ServerVersion}}"]);
  const compose = probe("docker", ["compose", "version"]).ok;
  const xvfb = probe("Xvfb", ["-help"]).ok;
  const xauth = probe("xauth", ["-V"]).ok;
  const display = probe("xvfb-run", ["-a", "true"], 15_000).ok;
  const dbus = probe("dbus-run-session", ["--version"]).ok;
  const gtk = installed("libgtk-3-0") || installed("libgtk-3-0t64");
  const keyring = installed("gnome-keyring");
  const notifications = installed("libnotify4");
  const saver = installed("libxss1");
  const secret = installed("libsecret-1-0");
  const shell = "/opt/pw-browsers/chromium_headless_shell-1254/chrome-headless-shell-linux64/chrome-headless-shell";
  let chromium = false, chromiumDeps = false;
  try {
    accessSync(shell, constants.X_OK);
    chromium = true;
    const linked = probe("ldd", [shell]);
    chromiumDeps = linked.ok && !linked.text.includes("not found");
  } catch { /* The pinned browser is absent. */ }
  const psql = probe("psql", ["--version"]).ok;
  const pg = docker.ok ? await postgres() : { start: false, migrate: false, query: false, error: docker.text };
  const flag = value => value ? "yes" : "no";
  // The last line fits the shared report's bounded stdout tail, including the supplemental capabilities.
  const measurements = { node, node22: node22 || "missing", pnpm: pnpm.ok ? pnpm.text : "missing", corepack: corepack.ok,
    docker: docker.ok ? docker.text : "missing", zsh, uv: uv.ok, python313: python.ok, xvfb, xvfbRun: display,
    xauth, dbus, gtk3: gtk, keyring, notifications, screenSaver: saver, secret, chromiumDeps, chromium, psql,
    pgStart: pg.start, pgMigrate: pg.migrate, pgQuery: pg.query };
  for (const [name, value] of Object.entries(measurements)) console.log(`${name}: ${typeof value === "boolean" ? flag(value) : value}`);
  if (pg.error) console.error(redactSecrets(pg.error));
  console.log("CLOUD_CAPABILITY_STATUS " + JSON.stringify({
    defaultDaemon: docker.ok ? "YES" : "NO", defaultHello: "NO", vfsDaemon: "NO", vfsHello: "NO", compose: compose ? "YES" : "NO",
    electronVersion: "NO", electronWindow: "NO",
  }));
  console.log("CLOUD_HOST_RUNTIME " + JSON.stringify({
    commit, nodeMajor: Number(node.split(".")[0]), checks: {
      workspace: true, nonRoot: process.getuid() !== 0, ports: false, chromium: chromiumDeps, gitUtc: false,
      controlNamespace: false, chromium1254: chromiumDeps, docker: docker.ok, dockerBootstrap: docker.ok && compose,
      display, zsh, uv: uv.ok, python313: python.ok, node24: node.startsWith("24."), pnpm: pnpm.ok,
    },
  }));
  const short = [node, node22 ?? "-", pnpm.ok ? pnpm.text.split("\n").at(-1) : "-", docker.ok ? docker.text : "-",
    process.getuid(), probe("uname", ["-m"]).text, probe("dpkg", ["--print-architecture"]).text];
  console.log("CLOUD_RESIDENT_TOOLS " + JSON.stringify([short, Object.values(measurements).filter(value => typeof value === "boolean").map(Number).join("")]));
}

if (process.argv[1] === residentProbeScript) {
  await main();
}
