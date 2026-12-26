import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { checkCloudSetup, cloudSetupScript } from "./cloud-environment.mjs";
// The ClosedLoop build's own setup script, which carries the repository tools vibe's generic template leaves out.
import { checkCloudSetup as providerCheckSetup, cloudSetupScript as providerSetup } from "../../../../vibe-closedloop/lib/vibe/scripts/cloud-environment.mjs";
import { CLOUD_CAPABILITIES_COMMAND } from "./cloud-check-command.mjs";
import { confirmCloudEnvironment, recordRuntimeFromValidation, lastSetupMeasurement } from "./cloud-validation-environment.mjs";
import { PACKAGE_REPAIR, repairHostPackages } from "./cloud-validation-host.mjs";
import { makeHome } from "../../../../vibe/skills/vibe/scripts/test-fixtures.mjs";

const STALE_PROOF_AGE_MS = 9 * 60 * 60_000;

test("AC-102 check requires current measured account, environment and every check its setup script installs", (t) => {
  const f = makeHome("vibe-cloud-setup-");
  t.after(f.cleanup);
  const pin = { accountUuid: "a0a01111-1111-4111-a111-111111111111", organizationUuid: "b0b01111-1111-4111-a111-111111111111", environmentId: "env_Fixture" };
  const account = { uuid: pin.accountUuid, organizationUuid: pin.organizationUuid };
  const tool = { commit: "a".repeat(40), ref: "refs/heads/proof" };
  const setup = cloudSetupScript();
  const checks = { workspace: true, nonRoot: true, ports: true, chromium: true, gitUtc: true, ...Object.fromEntries(setup.checks.map((key) => [key, true])) };
  const remote = (action) => {
    assert.equal(action, "list");
    return { data: [{ id: "standing", job_config: { ccr: { environment_id: pin.environmentId } } }] };
  };
  const check = (options = {}) => checkCloudSetup({ claudeEnvironment: pin.environmentId }, {
    home: f.home, account, environmentPin: pin, remote, ...options });
  const record = (flags, at = Date.now()) => confirmCloudEnvironment({ home: f.home, pin, environmentId: pin.environmentId,
    tool, sessionId: "session-fixture", completed: true, now: at, outcome: { name: "cloud-capabilities", exitCode: 0,
      stdoutTail: "CLOUD_HOST_RUNTIME " + JSON.stringify({ commit: tool.commit, checks: flags }) } });
  const refused = (result) => {
    assert.equal(result.ok, false);
    const row = result.checks.find((entry) => entry.check === "lane-tools");
    for (const pattern of [/claude.ai\/code/, /Setup script/, /cloud-env-setup/, /CLOUD_CLAUDE_ENV/, /config.env/]) assert.match(row?.detail, pattern);
    assert.equal(row.setupScript, setup.text, "the check prints the setup script this install uses");
  };
  refused(check({ remote: () => ({ data: [] }) }));
  refused(check());
  record(checks);
  assert.equal(check().ok, true);
  refused(check({ account: { ...account, uuid: "b0b02222-2222-4222-b222-222222222222" } }));
  refused(check({ environmentPin: null }));
  for (const name of setup.checks) {
    record({ ...checks, [name]: false });
    refused(check());
  }
  // The browser revision is now the provider's own setup check (AC-5), so its build still refuses a previous revision.
  const own = { ...checks, ...Object.fromEntries(providerSetup().checks.map((key) => [key, true])) };
  const providerCheck = () => providerCheckSetup({ claudeEnvironment: pin.environmentId }, { home: f.home, account, environmentPin: pin, remote });
  record(own);
  assert.equal(providerCheck().ok, true);
  record({ ...own, chromium1254: false });
  assert.equal(providerCheck().ok, false, "a previous browser revision cannot satisfy the canonical setup");
  // ISS-15030 AC-1 (operator ruling): a stale proof whose tools were all measured present no longer fails lane-tools or
  // asks for the setup script; it asks only for a fresh capability run. A stale proof with a tool measured false still refuses.
  record(checks, Date.now() - STALE_PROOF_AGE_MS);
  const stale = check().checks.find((entry) => entry.check === "lane-tools");
  assert.equal(stale.ok, null);
  assert.match(stale.detail, /needs a fresh capability run before capability lanes/);
  record({ ...checks, [setup.checks[0]]: false }, Date.now() - STALE_PROOF_AGE_MS);
  refused(check());
});

test("ISS-14874 AC-5 vibe's template keeps what any repository needs; a provider's recipe names its own script and checks", (t) => {
  const generic = cloudSetupScript({ recipe: {} });
  assert.match(generic.file, /skills\/fleet-orchestrator\/templates\/cloud-env-setup\.sh$/);
  assert.deepEqual(generic.checks, ["pnpm", "display"]);
  for (const own of [/zsh/, /node24|latest-v24/, /chromium_headless_shell/, /uv python install/]) assert.doesNotMatch(generic.text, own, "one repository's tools live in its provider");
  const f = makeHome("vibe-provider-setup-");
  t.after(f.cleanup);
  mkdirSync(path.join(f.root, "templates"));
  writeFileSync(path.join(f.root, "templates/own.md"), "# Own\n\n```bash\n#!/bin/bash\necho own\n```\n");
  const own = cloudSetupScript({ root: f.root, recipe: { setupScript: { file: "templates/own.md", checks: ["zsh", "display", "unknown", "zsh"] } } });
  assert.deepEqual(own, { file: path.join(f.root, "templates/own.md"), text: "#!/bin/bash\necho own\n", checks: ["zsh", "display"] });
  assert.equal(cloudSetupScript({ recipe: { setupScript: { file: "../escape.md" } } }).file, generic.file, "a path outside the install is never read");
  const built = providerSetup();
  assert.match(built.file, /cloud-env-setup-closedloop\.md$/, "the built provider names its own script");
  assert.deepEqual(built.checks, ["zsh", "uv", "python313", "node24", "pnpm", "chromium1254", "display"]);
});

test("ISS-14023 an apt mirror outage does not abort either setup script", (t) => {
  const f = makeHome("vibe-cloud-apt-outage-");
  t.after(f.cleanup);
  const bin = path.join(f.root, "bin");
  mkdirSync(bin);
  const fake = (name, body) => writeFileSync(path.join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  fake("dpkg", "exit 0");
  fake("dpkg-query", "exit 0");
  fake("id", "echo 1000");
  fake("apt-get", 'echo "HTTP 503: mirror unavailable" >&2; exit 100');
  fake("sudo", 'case "$1" in apt-get|env) exec "$@";; *) exit 1;; esac');
  for (const name of ["curl", "uv", "corepack", "npx", "pnpm"]) fake(name, "exit 1");
  fake("sleep", "exit 0");
  const scripts = [cloudSetupScript({ recipe: {} }).text, providerSetup().text];
  for (const script of scripts) {
    const ran = spawnSync("bash", [], { input: script, encoding: "utf8", env: { HOME: f.home, PATH: `${bin}:/usr/bin:/bin` } });
    assert.equal(ran.status, 0, ran.stderr);
    assert.match(ran.stderr, /apt update failed/);
    assert.match(ran.stderr, /Xvfb, xauth and D-Bus install failed/);
  }
});

test("ISS-14023 CI retries via apt and installs zsh from an independent source when apt is unavailable", (t) => {
  const f = makeHome("vibe-ci-zsh-outage-");
  t.after(f.cleanup);
  const bin = path.join(f.root, "bin"), log = path.join(f.root, "log");
  mkdirSync(bin);
  const fake = (name, body) => writeFileSync(path.join(bin, name), `#!/bin/bash\necho "${name} $*" >> "$LOG"\n${body}\n`, { mode: 0o755 });
  fake("sudo", 'case " $* " in *" $APT_STAGE "*) printf "%s\\n" "$APT_ERROR" >&2; exit 100;; esac');
  fake("brew", 'if [[ $1 == "install" ]]; then exit "$BREW_EXIT"; fi\nprintf "%s\\n" "$WORK"');
  const workflow = readFileSync(new URL("../../../../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const step = /- name: Install zsh for the shell script tests\n([\s\S]*?)\n      - name:/.exec(workflow)[1];
  const body = step.replace(/^        run:(?: \|)?\s*/m, "");
  // The fake zsh binary exercises the fallback's version check without being on the setup PATH.
  mkdirSync(path.join(f.root, "fallback", "bin"), { recursive: true });
  writeFileSync(path.join(f.root, "fallback", "bin", "zsh"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
  const githubPath = path.join(f.root, "github-path");
  const run = (aptError, brewExit = 0, stage = "update") => spawnSync("/bin/bash", ["-ec", body], { encoding: "utf8",
    env: { PATH: bin, WORK: path.join(f.root, "fallback"), LOG: log, GITHUB_PATH: githubPath,
      APT_ERROR: aptError, APT_STAGE: stage, BREW_EXIT: String(brewExit) } });
  const mirror = "Err:1 http://archive.ubuntu.com/ubuntu noble InRelease\n  Temporary failure resolving 'archive.ubuntu.com'";
  const ran = run(mirror);
  assert.equal(ran.status, 0, ran.stderr);
  const calls = readFileSync(log, "utf8");
  assert.match(calls, /sudo apt-get .*Acquire::Retries=3 .*update/);
  assert.match(calls, /brew install zsh/);
  assert.equal(readFileSync(githubPath, "utf8"), `${f.root}/fallback/bin\n`);
  for (const failure of ["E: Sub-process /usr/bin/dpkg returned an error code (1)", "sudo: a password is required",
    mirror + "\nE: Sub-process /usr/bin/dpkg returned an error code (1)"]) {
    writeFileSync(log, "");
    const refused = run(failure, 0, "install");
    assert.equal(refused.status, 100, refused.stderr);
    assert.match(refused.stderr, /dpkg|sudo/);
    assert.doesNotMatch(readFileSync(log, "utf8"), /brew/);
  }
  assert.equal(run("E: Failed to fetch http://archive.ubuntu.com/zsh.deb  403 Forbidden", 0, "install").status, 0);
  assert.equal(run(mirror, 72).status, 72);
});

test("ISS-14874 AC-1 the setup scripts install Xvfb, xauth, Chromium's system dependencies and GTK 3, and the provider's carries vibe's display block verbatim", (t) => {
  const generic = cloudSetupScript({ recipe: {} }).text;
  const display = generic.slice(generic.indexOf("  # BEGIN display stack"), generic.indexOf("  # END display stack"));
  assert.ok(display.length > 0);
  for (const piece of ["apt_install xvfb xauth dbus", "apt_install libgtk-3-0t64 || apt_install libgtk-3-0", "playwright@1.65.0 install-deps chromium",
    "for tool in Xvfb xvfb-run xauth dbus-run-session"]) assert.ok(display.includes(piece), piece);
  const provider = providerSetup().text;
  assert.ok(provider.includes(display), "the provider's script installs the same display stack");
  assert.match(provider, /apt_install gnome-keyring/);
  for (const script of [generic, provider]) {
    assert.ok(script.indexOf(PACKAGE_REPAIR) > 0 && script.indexOf(PACKAGE_REPAIR) < script.indexOf("apt-get install"), "package repair runs before any install");
    assert.equal(spawnSync("bash", ["-n"], { input: script }).status, 0, "the script parses");
  }
  // Run the display block against fakes: an Ubuntu 24.04 apt that knows GTK 3 only as libgtk-3-0t64.
  const f = makeHome("vibe-display-setup-");
  t.after(f.cleanup);
  const bin = path.join(f.root, "bin"), log = path.join(f.root, "log");
  mkdirSync(bin);
  writeFileSync(log, "");
  const fake = (name, body) => writeFileSync(path.join(bin, name), `#!/bin/bash\necho "${name} $*" >> "$LOG"\n${body}\n`, { mode: 0o755 });
  fake("apt-get", 'case " $* " in *" libgtk-3-0 "*) exit 100;; *" xvfb "*) for b in Xvfb xvfb-run xauth dbus-run-session; do printf "#!/bin/sh\\n" > "$BIN/$b"; chmod +x "$BIN/$b"; done;; esac');
  fake("npx", "exit 0");
  const ran = spawnSync("bash", ["-c", 'SUDO=""\n' + display + "echo done"], { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, LOG: log, BIN: bin } });
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n").map((line) => line.replace(/ -o \S+/g, "")), [
    "apt-get update",
    "apt-get install -y --no-install-recommends xvfb xauth dbus",
    "apt-get install -y --no-install-recommends libgtk-3-0t64",
    "npx --yes playwright@1.65.0 install-deps chromium",
  ]);
});

test("ISS-14874 AC-1 AC-5 the provider installs the Desktop libraries after the keyring and reports an unavailable package", (t) => {
  const provider = providerSetup().text;
  const block = provider.slice(provider.indexOf("  # BEGIN display stack"), provider.indexOf("  # Install the shared browser"));
  assert.ok(block.includes("gnome-keyring"), "the block runs through the provider's own Desktop packages");
  const f = makeHome("vibe-provider-libs-");
  t.after(f.cleanup);
  const bin = path.join(f.root, "bin"), log = path.join(f.root, "log");
  mkdirSync(bin);
  const fake = (name, body) => writeFileSync(path.join(bin, name), `#!/bin/bash\necho "${name} $*" >> "$LOG"\n${body}\n`, { mode: 0o755 });
  fake("apt-get", 'case " $* " in *" libnotify4 "*) [ -z "$LIBS_FAIL" ] || exit 100;; *" xvfb "*) for b in Xvfb xvfb-run xauth dbus-run-session; do printf "#!/bin/sh\\n" > "$BIN/$b"; chmod +x "$BIN/$b"; done;; *" gnome-keyring "*) printf "#!/bin/sh\\n" > "$BIN/gnome-keyring-daemon"; chmod +x "$BIN/gnome-keyring-daemon";; esac');
  fake("npx", "exit 0");
  const setup = (env = {}) => {
    writeFileSync(log, "");
    const ran = spawnSync("bash", ["-c", 'SUDO=""\n' + block + "echo done"], { encoding: "utf8", env: { PATH: `${bin}:/usr/bin:/bin`, LOG: log, BIN: bin, ...env } });
    return { ...ran, installs: readFileSync(log, "utf8").trim().split("\n").filter((line) => line.startsWith("apt-get install")).map((line) => line.replace(/ -o \S+/g, "")) };
  };
  const passed = setup();
  assert.equal(passed.status, 0, passed.stderr);
  assert.equal(passed.stdout, "done\n");
  assert.deepEqual(passed.installs.slice(-3), ["gnome-keyring", "libnotify4 libxss1 libsecret-1-0", "bubblewrap socat"].map(names => `apt-get install -y --no-install-recommends ${names}`));
  const failed = setup({ LIBS_FAIL: "1" });
  assert.equal(failed.status, 0);
  assert.equal(failed.stdout, "done\n", "the setup can still start the session");
  assert.match(failed.stderr, /libnotify4, libxss1 and libsecret-1-0 install failed/);
});

test("ISS-16226 AC-129 a short refusal by the npm registry does not lose the browser, and a longer one or missing sandbox tools never fail the setup", (t) => {
  const provider = providerSetup().text;
  const f = makeHome("vibe-registry-setup-");
  t.after(f.cleanup);
  const bin = path.join(f.root, "bin"), log = path.join(f.root, "log");
  mkdirSync(bin);
  const fake = (name, body) => writeFileSync(path.join(bin, name), `#!/bin/bash\necho "${name} $*" >> "$LOG"\n${body}\n`, { mode: 0o755 });
  for (const name of ["dpkg", "dpkg-query", "curl", "uv", "pnpm", "sleep"]) fake(name, "exit 0");
  fake("id", "echo 1000");
  fake("sudo", 'case "$1" in apt-get|env) exec "$@";; mkdir) exit 0;; *) exit 1;; esac');
  fake("apt-get", 'case " $* " in *" $APT_REFUSES "*) exit 100;; esac');
  // The registry refuses each download REFUSALS times with HTTP 429, then answers.
  const registry = 'case " $* " in *" enable "*) exit 0;; esac\ncount=$(grep -c "^$(basename "$0") .*playwright" "$LOG")\n[ "$count" -gt "$REFUSALS" ] || { echo "HTTP 429" >&2; exit 1; }';
  for (const name of ["npx", "corepack"]) fake(name, registry);
  const setup = (refusals, refusedPackage = "none") => {
    writeFileSync(log, "");
    const ran = spawnSync("bash", [], { input: provider, encoding: "utf8",
      env: { HOME: f.home, PATH: `${bin}:/usr/bin:/bin`, LOG: log, REFUSALS: String(refusals), APT_REFUSES: refusedPackage } });
    assert.equal(ran.status, 0, ran.stderr);
    return { ...ran, calls: readFileSync(log, "utf8").trim().split("\n") };
  };
  const download = "corepack pnpm@12.14.0 --package=playwright@1.65.0 dlx playwright install chromium";
  const count = ({ calls }, call) => calls.filter(line => line === call).length;
  const short = setup(2);
  assert.equal(count(short, download), 3, "the third try gets the browser");
  assert.equal(count(short, "npx --yes playwright@1.65.0 install-deps chromium"), 3);
  assert.deepEqual(short.calls.filter(line => line.startsWith("sleep")), ["sleep 10", "sleep 30", "sleep 10", "sleep 30"]);
  assert.doesNotMatch(short.stderr, /Chromium install failed/);
  assert.equal(count(setup(0), download), 1);
  const long = setup(9);
  assert.equal(count(long, download), 3);
  assert.match(long.stderr, /Chromium install failed/);
  assert.ok(short.calls.some(line => /^apt-get install .* bubblewrap socat$/.test(line)));
  const without = setup(0, "bubblewrap");
  assert.match(without.stderr, /bubblewrap and socat install failed/);
  assert.equal(count(without, download), 1, "the steps after it still run");
});

test("AC-102 completion cannot rebind an unpinned, repinned or old run", (t) => {
  const f = makeHome("vibe-launch-proof-");
  t.after(f.cleanup);
  const pin = { accountUuid: "a0a01111-1111-4111-a111-111111111111", environmentId: "env_Fixture" };
  const checks = { workspace: true, nonRoot: true, ports: true, chromium: true, gitUtc: true, node24: true };
  const commit = "a".repeat(40);
  const outcome = { name: "cloud-capabilities", exitCode: 0, stdoutTail: "CLOUD_HOST_RUNTIME " + JSON.stringify({ commit, checks }) };
  const run = { runId: "run", routineId: "routine", sessionId: "session", startedAt: new Date().toISOString() };
  const measured = () => { const last = lastSetupMeasurement(f.home, pin, pin.accountUuid, pin.environmentId); return last?.fresh ? last.checks.node24 : undefined; };
  const canonical = [{name:outcome.name,command:CLOUD_CAPABILITIES_COMMAND,capabilityProbe:true}];
  const capture = (fields, lanes=canonical) => recordRuntimeFromValidation({ lanes, home: f.home, branch: "main", currentAccount: () => pin.accountUuid,
    ledger: () => ({ environmentPin: pin, runs: [{ ...run, ...fields }] }) }, { commit, lanes: [outcome] },
    { ...run, status: "completed", environment: { id: pin.environmentId } });
  capture({});
  assert.equal(measured(), undefined);
  capture({ accountUuid: "other", environmentId: pin.environmentId });
  assert.equal(measured(), undefined);
  capture({ ...pin, startedAt: new Date(Date.now() - STALE_PROOF_AGE_MS).toISOString() });
  assert.equal(measured(), undefined);
  capture(pin,[{name:outcome.name,command:"workflow step",workflow:{}}]);
  assert.equal(measured(),undefined);
  capture(pin);
  assert.equal(measured(), true);
});

test("AC-102 measures selected executables and exact required language versions; zsh counts only with both its packages configured", async () => {
  const { measureLaneTools } = await import("./cloud-capability-probe.mjs");
  const stdout = ["install ok installed\ninstall ok installed", "uv 0.10.2", "Python 3.13.3", "v24.1.2", "10.1.2"];
  const observe = (outputs) => {
    let index = 0;
    return measureLaneTools(async (name, args) => {
      assert.deepEqual([name, ...args], [
        ["dpkg-query", "-W", "-f=${Status}\\n", "zsh", "zsh-common"], ["uv", "--version"], ["uv", "run", "--offline", "--no-project", "--python", "3.13", "python", "--version"],
        ["node", "--version"], ["pnpm", "--version"],
      ][index]);
      const output = outputs[index++];
      return { result: output ? "YES" : "NO", output };
    });
  };
  assert.deepEqual(await observe(stdout), { zsh: true, uv: true, python313: true, node24: true, pnpm: true });
  assert.deepEqual(await observe(["", "", "Python 3.12.0", "v22.0.0", ""]), { zsh: false, uv: false, python313: false, node24: false, pnpm: false });
  // ISS-14476 r24: a cached environment held zsh and zsh-common unpacked, not configured; zsh --version still ran.
  for (const state of ["install ok installed\ninstall ok unpacked", "install ok unpacked\ninstall ok unpacked", "install ok installed"]) {
    assert.equal((await observe([state, ...stdout.slice(1)])).zsh, false, state);
  }
  // ISS-14476 cse_0197q288: the cloud sets UV_NATIVE_TLS, so uv prints its deprecation warning on the merged capture
  // ahead of the interpreter's version; the warning is not the version line, and a warning alone is no version.
  const warning = "warning: The `UV_NATIVE_TLS` environment variable is deprecated and will be removed in a future release. Use `UV_SYSTEM_CERTS` instead.";
  assert.equal((await observe([stdout[0], stdout[1], `${warning}\nPython 3.13.14`, ...stdout.slice(3)])).python313, true);
  assert.equal((await observe([stdout[0], stdout[1], `${warning}\nPython 3.12.0`, ...stdout.slice(3)])).python313, false);
  assert.equal((await observe([stdout[0], stdout[1], warning, ...stdout.slice(3)])).python313, false);
});

test("ISS-14476 setup finishes interrupted dpkg configuration with no prompt, installs zsh unless both packages are configured, and reports failures", (t) => {
  const f = makeHome("vibe-zsh-setup-");
  t.after(f.cleanup);
  const template = providerSetup().text.split("\n");
  const start = template.findIndex((line) => line.startsWith("  # zsh (CI's node-tests lane)"));
  const end = template.findIndex((line) => line.startsWith("  # uv + Python 3.13"));
  assert.ok(start > 0 && end > start, "the template's zsh block is found");
  const bin = path.join(f.root, "bin"), state = path.join(f.root, "state"), log = path.join(f.root, "log");
  mkdirSync(bin);
  // dpkg and apt-get record any input they could read: a conffile prompt reads its answer from there.
  const fake = (name, body, prompts = true) => writeFileSync(path.join(bin, name),
    `#!/bin/bash\n${prompts ? `if read -r line; then echo "${name} read input" >> "$LOG"; fi\n` : ""}${body}\n`, { mode: 0o755 });
  fake("dpkg", 'echo "dpkg $* frontend=$DEBIAN_FRONTEND" >> "$LOG"\n[ -n "$CONFIGURE_FAILS" ] && exit 1\n[ -n "$CONFIGURE_LEAVES" ] && exit 0\nsed -i.bak s/unpacked/installed/ "$STATE"; exit 0');
  fake("dpkg-query", 'case "$*" in *binary:Package*) awk \'NR == 1 { print $0 " zsh" } NR == 2 { print $0 " zsh-common" }\' "$STATE"; exit 0;; -W) exit 0;; esac\n[ -s "$STATE" ] || exit 1\ncat "$STATE"', false);
  fake("apt-get", 'echo "apt-get $* frontend=$DEBIAN_FRONTEND" >> "$LOG"\ncase " $* " in *" install "*) [ -n "$APT_FAILS" ] && exit 100; printf \'install ok %s\\ninstall ok %s\\n\' "${LEAVES:-installed}" "${LEAVES:-installed}" > "$STATE";; esac');
  const setup = (before, env = {}) => {
    writeFileSync(state, before);
    writeFileSync(log, "");
    const child = spawnSync("bash", ["-c", 'SUDO=""\n' + template.slice(start, end).join("\n") + "\necho done"], { encoding: "utf8", input: "y\ny\n",
      env: { PATH: `${bin}:/usr/bin:/bin`, STATE: state, LOG: log, ...env } });
    return { status: child.status, stdout: child.stdout, stderr: child.stderr, log: readFileSync(log, "utf8").trim().split("\n").filter(Boolean) };
  };
  const configure = "dpkg --force-confdef --force-confold --configure -a frontend=noninteractive";
  const install = "apt-get install -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold zsh frontend=noninteractive";
  const unpacked = "install ok unpacked\ninstall ok unpacked\n", installed = "install ok installed\ninstall ok installed\n";
  assert.deepEqual(setup(unpacked), { status: 0, stdout: "done\n", stderr: "", log: [configure] }, "r24's unpacked packages are configured in place");
  assert.deepEqual(setup(installed), { status: 0, stdout: "done\n", stderr: "", log: [configure] });
  assert.deepEqual(setup(""), { status: 0, stdout: "done\n", stderr: "", log: [configure, "apt-get update frontend=", install] }, "absent packages are installed");
  assert.deepEqual(setup("install ok installed\n"), { status: 0, stdout: "done\n", stderr: "", log: [configure, "apt-get update frontend=", install] },
    "zsh without zsh-common is installed again");
  for (const [before, env, diagnostic] of [
    [unpacked, { CONFIGURE_FAILS: "1" }, /dpkg --configure -a failed/],
    ["", { APT_FAILS: "1" }, /zsh install failed/],
    ["", { LEAVES: "unpacked" }, /zsh is not configured: install ok unpacked install ok unpacked/],
    [unpacked, { CONFIGURE_LEAVES: "1" }, /dpkg left packages partly installed: zsh:unpacked zsh-common:unpacked/],
  ]) {
    const result = setup(before, env);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, "done\n");
    assert.match(result.stderr, diagnostic);
    assert.deepEqual(result.log, [configure, "apt-get update frontend=", install]);
  }
});

test("ISS-14476 the template runs the validation host's package repair verbatim, before it installs zsh", () => {
  const template = providerSetup().text;
  const at = template.indexOf(PACKAGE_REPAIR);
  assert.ok(at > 0, "the template holds the exact lines cloud validation runs before any lane");
  assert.ok(at < template.indexOf("apt-get install"), "the repair comes before the zsh install");
});

test("ISS-14476 the host package repair finishes unpacked packages with no prompt, names them, fails on a package left partly installed, and runs only as root with dpkg", (t) => {
  const f = makeHome("vibe-package-repair-");
  t.after(f.cleanup);
  const bin = path.join(f.root, "bin"), state = path.join(f.root, "state"), log = path.join(f.root, "log"), mode = path.join(f.root, "mode");
  const database = path.join(f.root, "status");
  mkdirSync(bin);
  writeFileSync(database, "");
  // The repair passes only PATH, so each fake reads its fixture from a fixed path and records any input it could read.
  const fake = (name, body) => writeFileSync(path.join(bin, name), `#!/bin/bash\nif read -r line; then echo "${name} read input" >> "${log}"; fi\n${body}\n`, { mode: 0o755 });
  fake("dpkg", `echo "dpkg $* frontend=$DEBIAN_FRONTEND" >> "${log}"\ncase "$(cat "${mode}")" in fails) exit 1;; leaves) exit 0;; esac\nsed -i.bak 's/ unpacked / installed /' "${state}"`);
  fake("dpkg-query", `case "$*" in *binary:Package*) cat "${state}";; esac`);
  const environment = { PATH: `${bin}:/usr/bin:/bin` };
  const repair = (before, how = "") => {
    writeFileSync(state, before);
    writeFileSync(mode, how);
    writeFileSync(log, "");
    return { ...repairHostPackages({ uid: 0, database, environment }), log: readFileSync(log, "utf8").trim().split("\n").filter(Boolean) };
  };
  const stale = "install ok unpacked zsh\ninstall ok unpacked zsh-common\ninstall ok installed bash\ndeinstall ok config-files old\nunknown ok not-installed gone\n";
  const configure = "dpkg --force-confdef --force-confold --configure -a frontend=noninteractive";
  assert.deepEqual(repair(stale), { exitCode: 0, partlyInstalled: ["zsh:unpacked", "zsh-common:unpacked"], detail: "", log: [configure] },
    "r24's unpacked packages are finished and named");
  assert.deepEqual(repair(stale.replaceAll(" unpacked ", " installed ")), { exitCode: 0, partlyInstalled: [], detail: "", log: [configure] });
  assert.deepEqual(repair("install reinstreq half-installed zsh\n", "leaves"), { exitCode: 1, partlyInstalled: ["zsh:half-installed"],
    detail: "exit 1; dpkg left packages partly installed: zsh:half-installed", log: [configure] }, "a package configure cannot finish fails the repair");
  assert.deepEqual(repair(stale, "fails"), { exitCode: 1, partlyInstalled: ["zsh:unpacked", "zsh-common:unpacked"],
    detail: "exit 1; dpkg --configure -a failed", log: [configure] });
  writeFileSync(log, "");
  assert.equal(repairHostPackages({ uid: 1000, database, environment }), null, "only root repairs");
  assert.equal(repairHostPackages({ uid: 0, database: path.join(f.root, "absent"), environment }), null, "a host with no dpkg database has nothing to repair");
  assert.equal(readFileSync(log, "utf8"), "", "neither runs dpkg");
});
