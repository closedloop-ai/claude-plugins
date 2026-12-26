import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createHash } from "node:crypto";
import { parseValidationResult, readValidationArtifact, validateValidationRequest, validationBrief, validationLanes } from "../../../../vibe-closedloop/lib/vibe/scripts/cloud-worker.mjs";
import { LANE_DISCIPLINE, outcomeInstruction, outcomeSpec } from "../../../../vibe-closedloop/lib/vibe/scripts/cloud-outcome-instruction.mjs";
import { hostOutcomeSpec, runCloudHostPlan } from "../../../../vibe-closedloop/lib/vibe/scripts/cloud-validation-host.mjs";
import { cloudRecipe } from "../../../../vibe-closedloop/lib/vibe/scripts/cloud-validation-recipes.mjs";
import { resolveCloudE2ELane } from "../../../../vibe-closedloop/lib/vibe/scripts/cloud-validation-e2e.mjs";
import { directValidationLanes } from "../../../../vibe-closedloop/lib/vibe/scripts/cloud-check-command.mjs";
import { git, makeCheckout, makeHome } from "../../../../vibe/skills/vibe/scripts/test-fixtures.mjs";
import { dockerBootstrapMeasured, probeCloudCapabilities } from "./cloud-capability-probe.mjs";
import { desktopSuiteCommand, dockerStartCommand } from "./cloud-validation-e2e.mjs";
import { managedWebContainerCommand, webContainerArgv } from "./cloud-validation-container.mjs";
import { claimInterruptedReport, claimManagedPhase, containerLaneResult, interruptedManagedLanes, recordManagedLaneEnd, recordManagedLaneStart } from "./cloud-host-lifecycle.mjs";
import { encodeOutcomes, MACHINE_OUTCOMES, outcomeLine } from "./cloud-outcome-artifact.mjs";
import { readProofReceipt } from "../../handoff/scripts/proof-receipts.mjs";
import { cloudSessionTools, readHostPlan } from "./cloud-outcome-test-fixture.mjs";

const desktopPath = "apps/desktop/test/e2e/approved.spec.ts";
const desktop = "pnpm --dir apps/desktop test:e2e test/e2e/approved.spec.ts";
const web = "e2e/run-containerized.sh -- --list";
const webHost = { tool: { commit: "a".repeat(40), ref: "refs/heads/vibe-proof" }, affected: [] };

// The committed Desktop job: its pre-suite steps and its suite step's D-Bus and keyring wrapper come from here.
const DESKTOP_WORKFLOW = [
  "on: pull_request",
  "jobs:",
  "  desktop-e2e:",
  "    runs-on: ubuntu-latest",
  "    defaults:",
  "      run:",
  "        working-directory: apps/desktop",
  "    steps:",
  "      - uses: actions/checkout@v4",
  "      - name: Install Electron system packages",
  "        run: sudo apt-get install -y xvfb",
  "      - name: Verify Electron binary",
  "        run: pnpm electron-check",
  "      - name: Build Desktop",
  "        run: pnpm build",
  "        env:",
  "          BUILD_MODE: e2e",
  "      - name: Run Desktop E2E",
  "        run: |",
  "          dbus-run-session -- bash -c 'echo \"\" | gnome-keyring-daemon --unlock; xvfb-run -a --server-args=\"-screen 0 1920x1080x24\" pnpm test:e2e -- --shard=${{ matrix.shard }}'",
  "",
].join("\n");

// symphony-alpha's Desktop job as committed (origin/main 423ee503, .github/workflows/desktop-e2e-validation.yml lines
// 230-394, its action-only and post-suite steps left out): a pre-suite step that writes GITHUB_ENV, and an apt step
// whose options sit on continuation lines.
const REAL_DESKTOP_WORKFLOW = `on: workflow_dispatch
jobs:
  desktop-e2e-validation:
    runs-on: linux_8_core_arm
    steps:
      - name: Checkout repository
        uses: actions/checkout@v7
        with:
          ref: \${{ github.event.client_payload.sha || github.sha }}
          persist-credentials: false

      - name: Load Turbo remote cache signing key
        env:
          SIGNING_KEY: \${{ github.event_name != 'workflow_dispatch' && secrets.TURBO_REMOTE_CACHE_SIGNATURE_KEY || '' }}
        run: |
          if [ -n "$SIGNING_KEY" ]; then
            echo "TURBO_REMOTE_CACHE_SIGNATURE_KEY=$SIGNING_KEY" >> "$GITHUB_ENV"
          fi

      # ISS-11337: the same store pin the queue tier's \`desktop-e2e\` uses.
      - name: Pin the pnpm store directory
        run: echo "pnpm_config_store_dir=\${HOME}/setup-pnpm/node_modules/.bin/store" >> "$GITHUB_ENV"

      - name: Setup pnpm
        timeout-minutes: 3
        uses: ./.github/actions/setup-pnpm

      - name: Install dependencies
        run: |
          pnpm config set fetch-retries 5
          pnpm config set fetch-retry-mintimeout 20000
          pnpm config set fetch-retry-maxtimeout 120000
          pnpm config set fetch-timeout 600000
          pnpm install --frozen-lockfile
        env:
          DATABASE_URL: postgresql://localhost:5432/placeholder

      - name: Install Electron runtime, display and keyring dependencies
        shell: bash
        run: |
          dry_run_status=0
          dry_run_output="$(pnpm exec playwright install-deps --dry-run chromium 2>&1)" || dry_run_status=$?
          printf '%s\\n' "$dry_run_output"

          playwright_deps=()
          runtime_deps=()
          if [ "$dry_run_status" != "0" ]; then
            expected_count="$(printf '%s\\n' "$dry_run_output" | sed -n 's/^Missing system dependencies (\\([0-9][0-9]*\\)):$/\\1/p')"
            if [ -z "$expected_count" ]; then
              echo "::error::playwright install-deps --dry-run failed without a missing-dependencies result"
              exit "$dry_run_status"
            fi
            while IFS= read -r package; do
              playwright_deps+=("$package")
            done < <(
              printf '%s\\n' "$dry_run_output" |
                sed -n '/^Missing system dependencies ([0-9][0-9]*):$/,$ s/^  \\([a-z0-9][a-z0-9+.-]*\\)$/\\1/p'
            )
            if [ "\${#playwright_deps[@]}" != "$expected_count" ]; then
              echo "::error::playwright dry-run declared \${expected_count} missing dependencies but yielded \${#playwright_deps[@]} safe package names"
              exit 1
            fi
            for package in "\${playwright_deps[@]}"; do
              case "$package" in
                fonts-freefont-ttf|fonts-ipafont-gothic|fonts-tlwg-loma-otf|fonts-unifont|fonts-wqy-zenhei|xfonts-cyrillic|xfonts-encodings|xfonts-scalable|xfonts-utils)
                  ;;
                *)
                  runtime_deps+=("$package")
                  ;;
              esac
            done
          fi

          sudo timeout -k 30 600 apt-get \\
            -o DPkg::Lock::Timeout=600 \\
            -o Acquire::Retries=3 \\
            install -y --no-install-recommends \\
            "\${runtime_deps[@]}" \\
            xvfb gnome-keyring libsecret-1-0

      - name: Verify Electron binary install
        run: pnpm -C apps/desktop verify:electron-binary

      - name: Build desktop
        run: pnpm --filter desktop run build

      - name: Enable per-spec coverage
        id: coverage-on
        if: needs.batch-target.outputs.coverage == 'true'
        continue-on-error: true
        shell: bash
        env:
          COVERAGE_DIR: \${{ runner.temp }}/desktop-e2e-coverage
          KEEP_RAW: \${{ needs.batch-target.outputs.keep_raw }}
          KEEP_RAW_DIR: \${{ runner.temp }}/desktop-e2e-raw-evidence
        run: |
          set -euo pipefail
          mkdir -p "$COVERAGE_DIR"
          echo "DESKTOP_E2E_COVERAGE_DIR=$COVERAGE_DIR" >> "$GITHUB_ENV"
          if [ "\${KEEP_RAW:-}" = "true" ]; then
            if mkdir -p "$KEEP_RAW_DIR"; then
              echo "DESKTOP_E2E_COVERAGE_KEEP_RAW_DIR=$KEEP_RAW_DIR" >> "$GITHUB_ENV"
            else
              echo "::warning::raw renderer evidence is off for this leg: its directory could not be created; coverage runs as with the switch off."
            fi
          fi

      # The queue tier's suite step (e2e-test.yml \`Run Electron e2e\`) with the
      # same two exit-code guards (ISS-5111, ISS-5804). No selection keys are
      # set, so the leg is the whole suite's \`DESKTOP_E2E_SHARD\` slice.
      - name: Run Electron e2e
        id: run-e2e
        working-directory: apps/desktop
        run: |
          set -o pipefail
          status=0
          dbus-run-session -- bash -c '
            echo -n "" | gnome-keyring-daemon --unlock --components=secrets >/dev/null 2>&1
            xvfb-run -a --server-args="-screen 0 1920x1080x24" pnpm test:e2e
          ' || status=$?
          assert_status=0
          node scripts/assert-e2e-results.mjs || assert_status=$?
          if [ "$assert_status" = "78" ]; then
            if [ "$status" = "1" ]; then
              status=0
            fi
          elif [ "$assert_status" != "0" ]; then
            status=1
          fi
          exit "$status"
        env:
          DESKTOP_E2E_SHARD: \${{ matrix.shard }}/\${{ matrix.total }}
`;

/** Use only a synthetic committed runner and stub capability commands. A lane cannot open a browser or Docker. */
function fixture(t, workflowFile = ".github/workflows/desktop-e2e-validation.yml") {
  const f = makeHome("vibe-cloud-e2e-");
  t.after(f.cleanup);
  const worktree = path.join(f.root, "repo");
  const { origin } = makeCheckout({ ...f, checkout: worktree, files: {
    "package.json": JSON.stringify({ scripts: { "docker:ensure": "node scripts/docker.mjs", "e2e:containerized": "bash e2e/run-containerized.sh" } }),
    "e2e/small.spec.ts": "export {};\n",
    "e2e/checks/other.spec.ts": "export {};\n",
    [desktopPath]: "export {};\n",
    "apps/desktop/test/e2e/second.spec.ts": "export {};\n",
    ...(workflowFile ? { [workflowFile]: DESKTOP_WORKFLOW } : {}),
    "e2e/run-containerized.sh": "#!/bin/sh\nprintf '%s\\n' SAFE-WEB-RUNNER\n",
  } });
  chmodSync(path.join(worktree, "e2e/run-containerized.sh"), 0o755);
  const gitBase = git(worktree, ["rev-parse", "HEAD"], f.home);
  const request = (command) => ({
    worktree, provider: "claude", model: "claude-sonnet-5-5", repository: "closedloop-ai/symphony-alpha",
    branch: "main", commit: gitBase, lanes: [{ name: "capability", command }],
  });
  const bin = path.join(f.root, "bin");
  mkdirSync(bin);
  const command = (name, body) => writeFileSync(path.join(bin, name), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
  command("pnpm", "printf 'SAFE-DESKTOP-RUNNER %s BUILD_MODE=%s DIR=%s\\n' \"$*\" \"${BUILD_MODE:-}\" \"$(basename \"$PWD\")\"");
  command("xvfb-run", "printf '%s\\n' SAFE-DISPLAYLESS-RUNNER; shift 2; exec \"$@\"");
  command("dbus-run-session", "printf '%s\\n' DBUS-SESSION; [ \"$1\" = -- ] && shift; exec \"$@\"");
  command("gnome-keyring-daemon", "printf '%s\\n' KEYRING-UNLOCKED");
  command("docker", "exit 0");
  const run = (shell, timeout = 8_000) => spawnSync("/bin/bash", ["-c", shell], {
    cwd: worktree, encoding: "utf8", env: { ...process.env, PATH: bin + ":" + process.env.PATH }, timeout,
  });
  return { request, command, run, bin, origin, root: f.root, home: f.home };
}

/**
 * A fake root Docker for the lane's own start, in a fresh state directory per call: each dockerd records its argv,
 * answers or exits as `outcome` says for its driver, logs a TERM it receives, and stops by itself once the test ends it.
 */
function fakeDocker(f, outcome) {
  const state = path.join(f.root, `docker-${++fakeDocker.runs}`);
  mkdirSync(state);
  const bit = (value) => (value ? 0 : 1);
  f.command("id", "printf '%s\\n' 0");
  f.command("dockerd", [
    'd=default; case " $* " in *" vfs "*) d=vfs;; esac',
    `printf '%s\\n' "$@" > "${state}/$d.args"`,
    `if [ $d = vfs ]; then ok=${bit(outcome.vfsDaemon)}; else ok=${bit(outcome.defaultDaemon)}; fi`,
    '[ $ok = 0 ] || { echo "$d daemon failed to start"; exit 1; }',
    `echo $d > "${state}/up"`,
    `trap 'echo "TERM $d" >> "${state}/signals"; rm -f "${state}/up"; exit 0' TERM`,
    `i=0; while [ ! -f "${state}/stop" ] && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done; rm -f "${state}/up"`,
  ].join("\n"));
  f.command("docker", [
    `case "$1" in compose) exit 0;; info) [ -f "${state}/up" ];; run) d=$(cat "${state}/up" 2>/dev/null)`,
    `  if [ "$d" = vfs ] && [ "${Boolean(outcome.vfsRateLimit)}" = true ]; then echo "registry replied HTTP 429" >&2; exit 125; fi`,
    `  if [ "$d" = default ] && [ "${Boolean(outcome.defaultRateLimit)}" = true ]; then echo "toomanyrequests: anonymous pull limit" >&2; exit 125; fi`,
    `  if [ "$d" = vfs ]; then exit ${bit(outcome.vfsHello)}; elif [ "$d" = default ]; then exit ${bit(outcome.defaultHello)}; else exit 1; fi;; esac`,
  ].join("\n"));
  const args = (driver) => existsSync(path.join(state, `${driver}.args`)) ? readFileSync(path.join(state, `${driver}.args`), "utf8").trim().split("\n").filter(Boolean) : null;
  const signals = () => existsSync(path.join(state, "signals")) ? readFileSync(path.join(state, "signals"), "utf8").trim().split("\n") : [];
  // Ending a fake daemon is its own stop file; wait until it has gone so the next run finds no daemon answering.
  const stop = () => {
    writeFileSync(path.join(state, "stop"), "");
    const pause = new Int32Array(new SharedArrayBuffer(4));
    for (const deadline = Date.now() + 5_000; existsSync(path.join(state, "up")) && Date.now() < deadline;) Atomics.wait(pause, 0, 0, 50);
  };
  return { args, signals, stop };
}
fakeDocker.runs = 0;
// The lane start waits in whole seconds per daemon (up to about 4 s when both drivers fail), so its runs get more room.
const DOCKER_RUN_MS = 30_000;

test("file arguments do not turn lint typecheck or unit tests into E2E", async () => {
  const { directValidationLanes } = await import("./cloud-check-command.mjs");
  const options = { readCommitted() { throw new Error("missing fixture"); } };
  const commands = [
    "pnpm exec biome check e2e/helpers/auth.ts",
    "pnpm exec biome check apps/desktop/test/e2e/foo.ts",
    "pnpm exec biome check apps/desktop/test/e2e/iss-7194-dashboard-pricing-capture.spec.ts",
    "pnpm exec biome check apps/api/__tests__/support/dashboard-price-capture-fixture.ts e2e/helpers/dashboard-price-capture.ts e2e/iss-7194-dashboard-pricing-capture.local-trusted.spec.ts",
    "pnpm exec tsc apps/desktop/test/e2e/foo.spec.ts",
    "pnpm exec eslint e2e/foo.spec.ts",
    "pnpm exec vitest run apps/desktop/test/e2e/foo.spec.ts",
  ];
  for (const command of commands) {
    const lane = { name: "check", command };
    let resolved;
    assert.doesNotThrow(() => { resolved = directValidationLanes({ lanes: [lane] }, options); });
    assert.deepEqual(resolved, [lane]);
  }
  for (const command of ["pnpm --dir apps/web test:e2e", "pnpm exec playwright test e2e/foo.spec.ts"]) {
    assert.throws(() => directValidationLanes({ lanes: [{ name: "check", command }] }, options),
      /Cloud E2E lanes need the repository's containerized web runner or its displayless Desktop suite/);
  }
});

test("ISS-14476 requires the committed cloud E2E harnesses", (t) => {
  const f = fixture(t);
  for (const argv of [web, desktop, "pnpm --dir apps/desktop test:e2e " + desktopPath]) {
    assert.doesNotThrow(() => validateValidationRequest(f.request(argv)));
    assert.match(validationLanes(f.request(argv)).lanes[0].cloudE2E, /CLOUD_E2E_UNAVAILABLE/);
  }
  for (const argv of [
    "e2e/run-containerized.sh --keep-up -- --list", web + " && echo ignored", "pnpm test:e2e",
    desktop + " --headed", desktop.replace("approved", "../approved"), desktop.replace("approved", "missing"),
    "pnpm exec playwright test --headed", "pnpm --dir apps/desktop test:e2e 'test/e2e/approved.spec.ts'",
  ]) {
    assert.throws(() => validateValidationRequest(f.request(argv)), /Cloud E2E lanes|committed file/);
  }
  const brief = validationBrief(f.request(desktop));
  const packed = / --desktop ([\w-]+)/.exec(brief)?.[1];
  assert.ok(packed, "the brief passes the lane to the Desktop supervisor");
  const lane = JSON.parse(Buffer.from(packed, "base64url").toString("utf8")).find(lane => lane.playwrightReport);
  assert.match(lane.command, /\(cd 'apps\/desktop' && bash -eo pipefail -c .*xvfb-run -a.*pnpm test:e2e test\/e2e\/approved\.spec\.ts/);
  assert.equal(lane.playwrightReport, "apps/desktop/playwright-report-e2e/results.json");
});

test("ISS-14476 refuses missing cloud Docker or displayless capability before invoking the harmless runners", (t) => {
  const f = fixture(t);
  f.command("docker", "exit 1");
  f.command("uname", "printf '%s\\n' Darwin");
  const result = (argv) => f.run(validationLanes(f.request(argv)).lanes[0].cloudE2E);
  const noDocker = result(web);
  assert.equal(noDocker.status, 78);
  assert.match(noDocker.stderr, /Docker daemon and Compose/);
  assert.doesNotMatch(noDocker.stdout, /SAFE-WEB/);
  const noDisplay = result(desktop);
  assert.equal(noDisplay.status, 78);
  assert.match(noDisplay.stderr, /Linux Xvfb and xauth/);
  assert.doesNotMatch(noDisplay.stdout, /SAFE-DESKTOP|SAFE-DISPLAYLESS/);
  f.command("docker", "exit 0");
  assert.match(result(web).stdout, /SAFE-WEB-RUNNER/);
  for (const name of ["Xvfb", "xauth"]) f.command(name, "exit 0");
  f.command("uname", "printf '%s\\n' Linux");
  assert.match(result(desktop).stdout, /SAFE-DISPLAYLESS-RUNNER/);
});

test("ISS-14874 AC-4 a Desktop lane runs the committed workflow's pre-suite steps and its suite wrapper for one spec", (t) => {
  const f = fixture(t);
  for (const name of ["Xvfb", "xauth"]) f.command(name, "exit 0");
  f.command("uname", "printf '%s\\n' Linux");
  const lane = validationLanes(f.request(desktop)).lanes[0];
  assert.doesNotMatch(lane.cloudE2E, /apt-get/, "machine provisioning belongs to the cloud setup script");
  const run = f.run(lane.cloudE2E);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.stdout.trim().split("\n"), [
    "SAFE-DESKTOP-RUNNER electron-check BUILD_MODE= DIR=desktop",
    "SAFE-DESKTOP-RUNNER build BUILD_MODE=e2e DIR=desktop",
    "DBUS-SESSION",
    "KEYRING-UNLOCKED",
    "SAFE-DISPLAYLESS-RUNNER",
    "SAFE-DESKTOP-RUNNER test:e2e test/e2e/approved.spec.ts BUILD_MODE= DIR=desktop",
  ], "verify, build, then the spec inside CI's D-Bus and keyring session, with the CI shard argument replaced by the spec");
  assert.match(run.stderr, /CLOUD_E2E_SKIPPED_STEP Install Electron system packages: it provisions the machine with apt/);
  assert.match(run.stderr, /CLOUD_E2E_STEP Verify Electron binary\nCLOUD_E2E_STEP Build Desktop\nCLOUD_E2E_STEP Run Desktop E2E/);
  f.command("pnpm", "case \"$*\" in build) exit 3;; esac; printf 'SAFE %s\\n' \"$*\"");
  const failed = f.run(lane.cloudE2E);
  assert.equal(failed.status, 3, "a failing pre-suite step fails the lane before the suite");
  assert.doesNotMatch(failed.stdout, /test:e2e/);
});

test("Desktop passes a CI-style group of committed specs through one displayless invocation", (t) => {
  const f = fixture(t);
  for (const name of ["Xvfb", "xauth"]) f.command(name, "exit 0");
  f.command("uname", "printf '%s\\n' Linux");
  const command = desktop + " apps/desktop/test/e2e/second.spec.ts";
  const run = f.run(validationLanes(f.request(command)).lanes[0].cloudE2E);
  assert.equal(run.status, 0, run.stderr);
  const testInvocations = run.stdout.split("\n").filter(line => line.includes("test:e2e"));
  assert.deepEqual(testInvocations, ["SAFE-DESKTOP-RUNNER test:e2e test/e2e/approved.spec.ts test/e2e/second.spec.ts BUILD_MODE= DIR=desktop"]);
  assert.throws(() => validationLanes(f.request(command.replace("second", "missing"))), /committed file.*missing/);
});

test("Desktop mutation selects one case with retries disabled and one worker", (t) => {
  const f = fixture(t);
  const title = "opens the shelf (once)";
  const { worktree } = f.request(desktop);
  const read = name => name === desktopPath ? Buffer.from(`test(${JSON.stringify(title)}, () => {});\n`)
    : readFileSync(path.join(worktree, name));
  const command = resolveCloudE2ELane(desktop, read, { path: desktopPath, case: title });
  assert.match(command, /test\/e2e\/approved\.spec\.ts:1 --retries=0 --workers=1 --no-deps --grep /);
  assert.ok(command.includes([...title].map(ch => "\\u" + ch.charCodeAt(0).toString(16).padStart(4, "0")).join("")));
  assert.doesNotMatch(command, /--shard|--headed/);
  assert.throws(() => desktopSuiteCommand(DESKTOP_WORKFLOW, "apps/desktop", "", {}, title), /exactly one spec/);
});

test("ISS-15038 the bare Desktop suite command runs CI's whole suite step, unnarrowed, after the same pre-suite steps", (t) => {
  const f = fixture(t);
  for (const name of ["Xvfb", "xauth"]) f.command(name, "exit 0");
  f.command("uname", "printf '%s\\n' Linux");
  const lane = validationLanes(f.request("pnpm --dir apps/desktop test:e2e")).lanes[0];
  const run = f.run(lane.cloudE2E);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.stdout.trim().split("\n"), [
    "SAFE-DESKTOP-RUNNER electron-check BUILD_MODE= DIR=desktop",
    "SAFE-DESKTOP-RUNNER build BUILD_MODE=e2e DIR=desktop",
    "DBUS-SESSION",
    "KEYRING-UNLOCKED",
    "SAFE-DISPLAYLESS-RUNNER",
    "SAFE-DESKTOP-RUNNER test:e2e BUILD_MODE= DIR=desktop",
  ], "the suite step runs as CI wrote it, with no spec and no shard argument");
  for (const argv of ["pnpm --dir apps/desktop test:e2e ", "pnpm --dir apps/desktop test:e2e --workers=4"]) {
    assert.throws(() => validateValidationRequest(f.request(argv)), /Cloud E2E lanes/);
  }
});

test("the Desktop lane selector command runs the main E2E workflow's committed displayless job", (t) => {
  const f = fixture(t, ".github/workflows/e2e-test.yml");
  for (const name of ["Xvfb", "xauth"]) f.command(name, "exit 0");
  f.command("uname", "printf '%s\\n' Linux");
  f.command("pnpm", "printf '%s [%s] [%s]\\n' \"$*\" \"${DESKTOP_E2E_SMOKE_TAG-unset}\" \"${DESKTOP_E2E_CHANGED_SPECS-unset}\"");
  for (const [prefix, expected] of [
    ["DESKTOP_E2E_SMOKE_TAG='' DESKTOP_E2E_CHANGED_SPECS=''", "[] []"],
    ['DESKTOP_E2E_SMOKE_TAG=@smoke DESKTOP_E2E_CHANGED_SPECS="one.spec.ts two.spec.ts"', "[@smoke] [one.spec.ts two.spec.ts]"],
  ]) {
    const lane = validationLanes(f.request(prefix + " pnpm --dir apps/desktop test:e2e")).lanes[0];
    assert.ok(lane.prerequisites.capabilities.includes("display"));
    const run = f.run(lane.cloudE2E);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.stdout.trim().split("\n"), [
      "electron-check [unset] [unset]", "build [unset] [unset]", "DBUS-SESSION", "KEYRING-UNLOCKED",
      "SAFE-DISPLAYLESS-RUNNER", "test:e2e " + expected,
    ]);
  }
  for (const prefix of ["BASH_ENV=/tmp/example", "DESKTOP_E2E_SMOKE_TAG='$(example)'"]) {
    assert.throws(() => validateValidationRequest(f.request(prefix + " pnpm --dir apps/desktop test:e2e")), /Cloud E2E lanes/);
  }
});

test("Desktop accepts the committed nightly shard and worker count through the displayless harness", (t) => {
  const f = fixture(t);
  const { worktree } = f.request(desktop);
  const workflow = ".github/workflows/desktop-e2e-validation.yml";
  writeFileSync(path.join(worktree, workflow), DESKTOP_WORKFLOW +
    "        env:\n          DESKTOP_E2E_SHARD: ${{ matrix.shard }}/${{ matrix.total }}\n          DESKTOP_E2E_WORKERS: '4'\n");
  git(worktree, ["add", workflow], f.home);
  git(worktree, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "Desktop CI selection"], f.home);
  for (const name of ["Xvfb", "xauth"]) f.command(name, "exit 0");
  f.command("uname", "printf '%s\\n' Linux");
  f.command("pnpm", "printf '%s [%s/%s]\\n' \"$*\" \"${DESKTOP_E2E_SHARD-unset}\" \"${DESKTOP_E2E_WORKERS-unset}\"");
  const request = f.request("DESKTOP_E2E_SHARD=2/3 DESKTOP_E2E_WORKERS=2 pnpm --dir apps/desktop test:e2e");
  request.commit = git(worktree, ["rev-parse", "HEAD"], f.home);
  const run = f.run(validationLanes(request).lanes[0].cloudE2E);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /SAFE-DISPLAYLESS-RUNNER\ntest:e2e \[2\/3\/2\]/);
});

test("submit names the missing committed Desktop harness and how to supply it", (t) => {
  const f = fixture(t, null);
  assert.throws(() => validateValidationRequest(f.request("pnpm --dir apps/desktop test:e2e")), (error) => {
    assert.match(error.message, /CLOUD_E2E_UNAVAILABLE.*\.github\/workflows\/desktop-e2e-validation\.yml is missing/);
    assert.match(error.message, /\.github\/workflows\/e2e-test\.yml is missing/);
    assert.match(error.message, /Commit a Desktop job.*apps\/desktop.*xvfb-run.*then submit that commit/);
    return true;
  });
});

test("ISS-14874 AC-4 a Desktop lane from the real workflow layout skips its runner-file and multi-line apt steps and reaches the suite", (t) => {
  const f = fixture(t);
  const command = desktopSuiteCommand(REAL_DESKTOP_WORKFLOW, "apps/desktop", "test/e2e/approved.spec.ts");
  assert.ok(!command.includes('>> "$GITHUB_ENV"'), "no step writes the runner's GITHUB_ENV");
  assert.doesNotMatch(command, /apt-get|sudo timeout/, "machine provisioning belongs to the cloud setup script");
  const scripts = path.join(f.root, "repo/apps/desktop/scripts");
  mkdirSync(scripts, { recursive: true });
  writeFileSync(path.join(scripts, "assert-e2e-results.mjs"), "");
  // GitHub's runner sets these on CI; a cloud lane has none.
  const run = f.run(`unset GITHUB_ENV GITHUB_OUTPUT GITHUB_PATH GITHUB_STEP_SUMMARY; ${command}`);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.stdout.trim().split("\n"), [
    "SAFE-DESKTOP-RUNNER config set fetch-retries 5 BUILD_MODE= DIR=repo",
    "SAFE-DESKTOP-RUNNER config set fetch-retry-mintimeout 20000 BUILD_MODE= DIR=repo",
    "SAFE-DESKTOP-RUNNER config set fetch-retry-maxtimeout 120000 BUILD_MODE= DIR=repo",
    "SAFE-DESKTOP-RUNNER config set fetch-timeout 600000 BUILD_MODE= DIR=repo",
    "SAFE-DESKTOP-RUNNER install --frozen-lockfile BUILD_MODE= DIR=repo",
    "SAFE-DESKTOP-RUNNER -C apps/desktop verify:electron-binary BUILD_MODE= DIR=repo",
    "SAFE-DESKTOP-RUNNER --filter desktop run build BUILD_MODE= DIR=repo",
    "DBUS-SESSION",
    "SAFE-DISPLAYLESS-RUNNER",
    "SAFE-DESKTOP-RUNNER test:e2e test/e2e/approved.spec.ts BUILD_MODE= DIR=desktop",
  ], "every pre-suite step the cloud can run, then the spec inside CI's D-Bus and keyring session");
  assert.match(run.stderr, /CLOUD_E2E_SKIPPED_STEP Load Turbo remote cache signing key: its env needs GitHub expressions or secrets/);
  assert.match(run.stderr, /CLOUD_E2E_SKIPPED_STEP Pin the pnpm store directory: it writes GITHUB_ENV, a file only GitHub's runner reads/);
  assert.match(run.stderr, /CLOUD_E2E_SKIPPED_STEP Install Electron runtime, display and keyring dependencies: it provisions the machine with apt/);
  assert.match(run.stderr, /CLOUD_E2E_SKIPPED_STEP Enable per-spec coverage: its condition needs\.batch-target\.outputs\.coverage == 'true' is not plain success/);
});

test("ISS-14874 AC-9 a containerized lane starts the daemon first when none answers", (t) => {
  const f = fixture(t);
  const state = path.join(path.dirname(f.request(web).worktree), "dockerd-started");
  f.command("id", "printf '%s\\n' 0");
  f.command("docker", `case "$1" in compose) exit 0;; info) [ -f '${state}' ];; esac`);
  f.command("dockerd", `: > '${state}'`);
  const started = f.run(validationLanes(f.request(web)).lanes[0].cloudE2E);
  assert.equal(started.status, 0, started.stderr);
  assert.match(started.stderr, /CLOUD_E2E_DOCKER starting dockerd/);
  assert.match(started.stdout, /SAFE-WEB-RUNNER/);
  rmSync(state);
  f.command("id", "printf '%s\\n' 1000");
  const refused = f.run(validationLanes(f.request(web)).lanes[0].cloudE2E);
  assert.equal(refused.status, 78);
  assert.match(refused.stderr, /cannot start one as root/);
  assert.doesNotMatch(refused.stdout, /SAFE-WEB/);
});

test("ISS-14874 AC-9 the web lane keeps a default dockerd that runs hello-world, else stops it and starts vfs on its own data root, else refuses with both logs", (t) => {
  const f = fixture(t);
  const lane = (outcome) => {
    const docker = fakeDocker(f, outcome);
    const ran = f.run(validationLanes(f.request(web)).lanes[0].cloudE2E, DOCKER_RUN_MS);
    docker.stop();
    return { ...ran, docker };
  };
  const kept = lane({ defaultDaemon: true, defaultHello: true, vfsDaemon: true, vfsHello: true });
  assert.equal(kept.status, 0, kept.stderr);
  assert.match(kept.stderr, /CLOUD_E2E_DOCKER dockerd runs with the default storage driver/);
  assert.match(kept.stdout, /SAFE-WEB-RUNNER/);
  assert.ok(kept.docker.args("default"), "the default dockerd started");
  assert.equal(kept.docker.args("vfs"), null, "no vfs dockerd starts when the default one runs hello-world");
  assert.deepEqual(kept.docker.signals(), [], "the running daemon is never signalled");

  const fellBack = lane({ defaultDaemon: true, defaultHello: false, vfsDaemon: true, vfsHello: true });
  assert.equal(fellBack.status, 0, fellBack.stderr);
  assert.match(fellBack.stderr, /the dockerd with the default storage driver did not answer and run hello-world/);
  assert.match(fellBack.stderr, /CLOUD_E2E_DOCKER dockerd runs with the vfs storage driver/);
  assert.match(fellBack.stdout, /SAFE-WEB-RUNNER/);
  assert.deepEqual(fellBack.docker.signals(), ["TERM default"], "only the default dockerd this lane started is stopped, before vfs starts");
  assert.deepEqual(fellBack.docker.args("vfs").slice(-4), ["--data-root", "/var/lib/vibe-docker-vfs", "--storage-driver", "vfs"]);

  const neither = lane({ defaultDaemon: false, defaultHello: false, vfsDaemon: false, vfsHello: false });
  assert.equal(neither.status, 78);
  assert.match(neither.stderr, /default daemon failed to start[\s\S]*vfs daemon failed to start/, "each failed daemon's log tail is on stderr");
  assert.match(neither.stderr, /CLOUD_E2E_UNAVAILABLE: no dockerd this lane started answered and ran hello-world, with the default or the vfs storage driver\./);
  assert.doesNotMatch(neither.stdout, /SAFE-WEB/, "the lane command never runs without a daemon");
});

test("ISS-14874 AC-9 a containerized pnpm lane starts Docker before its command, and a refused start leaves exit 78 and never runs it", (t) => {
  const f = fixture(t);
  const order = path.join(f.root, "order");
  f.command("pnpm", `echo "pnpm $* up=$(docker info >/dev/null 2>&1 && echo yes || echo no)" >> '${order}'`);
  const lane = validationLanes(f.request("pnpm docker:ensure")).lanes.at(-1);
  assert.equal(lane.containerPnpm, true);
  const outcome = (ran) => {
    const exitFile = /exit-file=(\S+)/.exec(ran.stdout)?.[1];
    assert.ok(exitFile, ran.stdout);
    t.after(() => rmSync(path.dirname(exitFile), { recursive: true, force: true }));
    return { exit: readFileSync(exitFile, "utf8"), log: readFileSync(path.join(path.dirname(exitFile), "output.log"), "utf8") };
  };
  const docker = fakeDocker(f, { defaultDaemon: true, defaultHello: true, vfsDaemon: true, vfsHello: true });
  const started = f.run(lane.cloudE2E, DOCKER_RUN_MS);
  docker.stop();
  assert.equal(started.status, 0, started.stderr);
  assert.equal(outcome(started).exit, "0\n");
  assert.equal(readFileSync(order, "utf8"), "pnpm docker:ensure up=yes\n", "the command runs once, after the lane's daemon answers");
  f.command("id", "printf '%s\\n' 1000");
  rmSync(order);
  const refused = f.run(lane.cloudE2E, DOCKER_RUN_MS);
  assert.equal(refused.status, 78);
  const { exit, log } = outcome(refused);
  assert.equal(exit, "78\n");
  assert.match(log, /cannot start one as root/);
  assert.equal(existsSync(order), false, "the repository command never runs");
});

test("ISS-14874 AC-9 measurement and lane start agree on every default and vfs outcome and start dockerd with the same arguments", async (t) => {
  const f = fixture(t);
  const recipe = { dockerDaemonArgs: ["--registry-mirror=https://mirror.example.test"] };
  const mirrors = ["--registry-mirror=https://mirror.example.test", "--registry-mirror=https://mirror.gcr.io"];
  const yes = (output = "") => ({ result: "YES", exitCode: 0, output }), no = (output = "") => ({ result: "NO", exitCode: 1, output });
  const isolation = new Set(["--host", "--exec-root", "--pidfile"]);
  const laneArgs = (args) => args.filter((arg, index) => !isolation.has(arg) && !isolation.has(args[index - 1]));
  const measure = async (outcome) => {
    const started = {};
    let driver = null;
    const report = await probeCloudCapabilities({ directory: mkdirSync(path.join(f.root, `probe-${++fakeDocker.runs}`), { recursive: true }), recipe,
      now: () => 0, wait: async () => {}, socketExists: () => true,
      start: (args) => {
        driver = args.includes("vfs") ? "vfs" : "default";
        started[driver] = args;
        const up = outcome[`${driver}Daemon`];
        return { status: () => (up ? null : no("exited")), output: () => "", stop: async () => true };
      },
      command: async (file, args) => {
        if (args.includes("hello-world")) return outcome[`${driver}Hello`] ? yes() : no();
        return yes("v43.8.4 Electron loaded about:blank on its virtual display");
      } });
    return { measured: dockerBootstrapMeasured(report, no()), started };
  };
  const corpus = [
    [{ defaultDaemon: true, defaultHello: true, vfsDaemon: true, vfsHello: true }, "default"],
    [{ defaultDaemon: true, defaultHello: false, vfsDaemon: true, vfsHello: true }, "vfs"],
    [{ defaultDaemon: false, defaultHello: false, vfsDaemon: true, vfsHello: true }, "vfs"],
    [{ defaultDaemon: true, defaultHello: false, vfsDaemon: true, vfsHello: false }, null],
    [{ defaultDaemon: false, defaultHello: false, vfsDaemon: false, vfsHello: false }, null],
  ];
  for (const [outcome, driver] of corpus) {
    const docker = fakeDocker(f, outcome);
    const ran = f.run(dockerStartCommand(recipe), DOCKER_RUN_MS);
    docker.stop();
    const { measured, started } = await measure(outcome);
    const row = JSON.stringify(outcome);
    assert.equal(ran.status, driver ? 0 : 78, `${row} ${ran.stderr}`);
    assert.equal(measured, driver !== null, `the measurement admits exactly when the lane start succeeds: ${row}`);
    if (driver) assert.match(ran.stderr, new RegExp(`dockerd runs with the ${driver} storage driver`), row);
    for (const name of ["default", "vfs"]) {
      if (docker.args(name)) assert.deepEqual(laneArgs(started[name]).filter((arg, index, args) => name === "vfs" || (arg !== "--data-root" && args[index - 1] !== "--data-root")),
        docker.args(name), `the probe's ${name} dockerd takes the lane's arguments: ${row}`);
    }
  }
  const docker = fakeDocker(f, corpus[1][0]);
  f.run(dockerStartCommand(recipe), DOCKER_RUN_MS);
  docker.stop();
  assert.deepEqual(docker.args("default"), mirrors, "the repository's daemon arguments reach the default dockerd");
  assert.deepEqual(docker.args("vfs"), [...mirrors, "--data-root", "/var/lib/vibe-docker-vfs", "--storage-driver", "vfs"],
    "and the vfs dockerd, on the vfs data root the probe measures");
  const { started } = await measure(corpus[1][0]);
  assert.deepEqual(laneArgs(started.vfs), [...mirrors, "--data-root", "/var/lib/vibe-docker-vfs", "--storage-driver", "vfs"]);
  assert.ok(mirrors.every(mirror => started.default.includes(mirror)));
});

test("ISS-14874 AC-9 AC-5 without provider data both the lane and probe use the public mirror", async (t) => {
  const f = fixture(t);
  const docker = fakeDocker(f, { defaultDaemon: true, defaultHello: false, vfsDaemon: true, vfsHello: true });
  const ran = f.run(dockerStartCommand({}), DOCKER_RUN_MS);
  docker.stop();
  assert.equal(ran.status, 0, ran.stderr);
  assert.ok(docker.args("default") && docker.args("vfs"), "both dockerds started, so their argument lists are real");
  const mirror = "--registry-mirror=https://mirror.gcr.io";
  assert.deepEqual(docker.args("default"), [mirror]);
  assert.deepEqual(docker.args("vfs"), [mirror, "--data-root", "/var/lib/vibe-docker-vfs", "--storage-driver", "vfs"]);
  const starts = [];
  await probeCloudCapabilities({ directory: f.root, recipe: {}, now: () => 0, wait: async () => {}, socketExists: () => true,
    start: (args) => { starts.push(args); return { status: () => null, output: () => "", stop: async () => true }; },
    command: async () => ({ result: "YES", exitCode: 0, output: "v43.8.4 Electron loaded about:blank on its virtual display" }) });
  assert.equal(starts.length, 2);
  assert.ok(starts.every((args) => args.includes(mirror)), "the probe uses the same default mirror");
});

test("ISS-16011 the container lane reports registry rate limits after trying both drivers", t => {
  const f = fixture(t);
  const run = outcome => {
    const docker = fakeDocker(f, { defaultDaemon: true, vfsDaemon: true, defaultRateLimit: true, ...outcome });
    try { return f.run(dockerStartCommand({}), DOCKER_RUN_MS); }
    finally { docker.stop(); }
  };
  const limited = run({ vfsRateLimit: true });
  assert.equal(limited.status, 78, limited.stderr);
  assert.match(limited.stderr, /CLOUD_DOCKER_RATE_LIMIT_FAILED/);
  assert.doesNotMatch(limited.stderr, /CLOUD_E2E_UNAVAILABLE/);
  const recovered = run({ vfsHello: true });
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.match(recovered.stderr, /dockerd runs with the vfs storage driver/);
  assert.doesNotMatch(recovered.stderr, /CLOUD_DOCKER_RATE_LIMIT_FAILED/);
});

test("AC-101 committed pnpm container lanes retain private output and a compact status", (t) => {
  const f = fixture(t);
  f.command("pnpm", "printf '%0600d' 0; printf 'fixture diagnosis' >&2; exit 7");
  for (const argv of ["pnpm docker:ensure", "pnpm e2e:containerized", "pnpm e2e:containerized -- --list", "pnpm e2e:containerized -- e2e/small.spec.ts"]) {
    const lane = validationLanes(f.request(argv)).lanes.at(-1);
    assert.equal(lane.containerPnpm, true);
    assert.ok(lane.prerequisites.capabilities.includes("dockerBootstrap"));
    const result = f.run(lane.cloudE2E);
    assert.equal(result.status, 7);
    assert.ok(result.stdout.length < 400);
    const output = /exit=7 log=(.+)/.exec(result.stdout)?.[1];
    assert.ok(output);
    t.after(() => rmSync(path.dirname(output), { recursive: true, force: true }));
    assert.match(readFileSync(output, "utf8"), /0{600}fixture diagnosis/);
    assert.equal(statSync(output).mode & 0o077, 0);
    assert.match(validationBrief(f.request(argv), webHost), /600000 ms/);
  }
  for (const argv of ["pnpm docker:ensure --other", "pnpm run e2e:containerized -- --headed", "pnpm run docker:ensure", "pnpm e2e:containerized -- e2e/unknown.spec.ts", "pnpm e2e:containerized -- --headed", "docker info"]) {
    assert.throws(() => validationLanes(f.request(argv)));
  }
});

test("the machine result references the actual combined private pnpm output",async t=>{
  const {mkdtempSync}=await import("node:fs");
  const {createHash}=await import("node:crypto");
  const {retainedContainerStream}=await import("./cloud-outcome-writer.mjs");
  const {encodeOutcomes,outcomeLine}=await import("./cloud-outcome-artifact.mjs");
  const {parseValidationResult}=await import("../../../../vibe-closedloop/lib/vibe/scripts/cloud-worker.mjs");
  const f=fixture(t);f.command("pnpm","printf 'original stdout';printf 'original stderr' >&2;exit 7");
  const dir=mkdtempSync("/tmp/vibe-lane-results-");t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const req=f.request("pnpm docker:ensure"),result=f.run(validationLanes(req).lanes[0].cloudE2E);
  const source=/log=(.+)/.exec(result.stdout)[1];t.after(()=>rmSync(path.dirname(source),{recursive:true,force:true}));
  writeFileSync(path.join(dir,"0.stdout"),result.stdout);
  const rec=retainedContainerStream(dir,0,result.status);
  assert.equal(readFileSync(rec.file,"utf8"),"original stdoutoriginal stderr");
  assert.equal(rec.sha256,createHash("sha256").update("original stdoutoriginal stderr").digest("hex"));
  const key=createHash("sha256").update(JSON.stringify(req)).digest("hex");
  const encoded=encodeOutcomes({commit:req.commit,repository:req.repository,host:"vm",directory:dir,key,lanes:[{exitCode:7,privateStreams:{stdout:rec,stderr:{bytes:0,sha256:"0".repeat(64)}}}]});
  assert.deepEqual(parseValidationResult(outcomeLine(encoded),req,{outcomeTransport:"machine-v2"}).lanes[0].combinedOutput,rec);
  assert.throws(()=>retainedContainerStream(dir,0,0),/wrapper exit/);
});

test("AC-101 the pre-dispatch log fit counts the prerequisite lanes validate adds and its advice matches that budget", async () => {
  const { requireOutcomeCapacity, logLaneCapacity } = await import("./cloud-outcome-artifact.mjs");
  assert.equal(logLaneCapacity(), 2);
  assert.doesNotThrow(() => requireOutcomeCapacity(2, null));
  assert.doesNotThrow(() => requireOutcomeCapacity(9, { path: "outcomes.json", branch: "results" }));
  assert.throws(() => requireOutcomeCapacity(3, null, ["setup:workspace:abc"]), (error) =>
    error.message.includes("resolves to 3 lanes, including 1 prerequisite lane validate adds (setup:workspace:abc)")
    && error.message.includes("holds at most 2; send at most 1 caller lane per request or authorize a validation-outcomes resultArtifact"));
  assert.throws(() => requireOutcomeCapacity(3, null), /resolves to 3 lanes, and the log holds at most 2; send at most 2 caller lanes per request/);
  assert.throws(() => requireOutcomeCapacity(4, null, ["setup:a", "setup:b"]), (error) =>
    /holds at most 2; authorize a validation-outcomes resultArtifact$/.test(error.message) && !error.message.includes("send at most"));
});

test("AC-101 the documented single-project spec form is admitted and a long lane leaves an exit file to poll", (t) => {
  const f = fixture(t);
  f.command("pnpm", "printf 'ran %s\\n' \"$*\"; exit 3");
  const argv = "pnpm e2e:containerized -- --project=local-trusted e2e/small.spec.ts";
  const lane = validationLanes(f.request(argv)).lanes.at(-1);
  assert.equal(lane.containerPnpm, true);
  const result = f.run(lane.cloudE2E);
  assert.equal(result.status, 3);
  const exitFile = /^started log=.+ exit-file=(.+\/exit)$/m.exec(result.stdout)?.[1];
  assert.ok(exitFile, "the exit-file path is printed before the lane runs");
  t.after(() => rmSync(path.dirname(exitFile), { recursive: true, force: true }));
  assert.equal(readFileSync(exitFile, "utf8"), "3\n");
  assert.match(readFileSync(path.join(path.dirname(exitFile), "output.log"), "utf8"), /ran e2e:containerized -- --project=local-trusted e2e\/small\.spec\.ts/);
  assert.match(validationBrief(f.request(argv), webHost), /poll that call's exit file with a foreground `until` loop/);
  assert.doesNotMatch(validationBrief(f.request(argv), webHost), /with stdout and stderr redirected into \$d/);
  for (const bad of ["pnpm e2e:containerized -- --project=a;b e2e/small.spec.ts", "pnpm e2e:containerized -- --project= e2e/small.spec.ts",
    "pnpm e2e:containerized -- --project=web --list",
    "pnpm docker:ensure -- --project=web e2e/small.spec.ts"]) {
    assert.throws(() => validationLanes(f.request(bad)), bad);
  }
});

test("containerized web validation supplies only the managed runner and forbids scripts, kills and restarts", (t) => {
  const f = fixture(t);
  for (const command of [web, "pnpm e2e:containerized -- e2e/small.spec.ts e2e/checks/other.spec.ts --grep-invert @quarantine"]) {
    const request = f.request(command);
    assert.throws(() => validationBrief(request), /requires the managed lane runner/);
    const brief = validationBrief(request, webHost);
    const plan = readHostPlan(brief);
    assert.deepEqual(plan.lanes.map((lane) => [lane.container, lane.command]), [[true, command]]);
    assert.match(brief, /Never write a lane script or run a lane by hand/);
    assert.match(brief, /Never kill, signal, stop or restart a started lane or runner/);
    assert.match(brief, /report-interrupted` once.*marks interrupted lanes not-run/);
    assert.doesNotMatch(brief, /ld=\$\(mktemp|write or rewrite that file yourself/);
  }
});

test("the managed host runs grouped web specs once and a killed lane cannot pass machine reporting", (t) => {
  const f = fixture(t);
  const command = "pnpm e2e:containerized -- e2e/small.spec.ts e2e/checks/other.spec.ts --grep-invert @quarantine";
  const request = f.request(command);
  const calls = [];
  const [result] = runCloudHostPlan({ checkout: request.worktree, directory: f.root, uid: 1000, gid: 1000,
    lanes: [{ ...request.lanes[0], container: true }], containerCommand: managedWebContainerCommand, containerResult: containerLaneResult,
    allocate: () => ({ first: 20000, last: 20031, release() {} }),
    run(bin, args) { calls.push([bin, args.slice(3)]); return { exitCode: 0, signal: "SIGTERM", stdoutTail: "", stderrTail: "" }; },
  });
  assert.deepEqual(calls, [["bash", command.split(" ")]]);
  assert.equal(result.exitCode, null);
  assert.equal(result.notRun, "the managed lane was killed or interrupted before it completed");
  const stream = { bytes: 0, sha256: createHash("sha256").update("").digest("hex") };
  const machine = { key: createHash("sha256").update(JSON.stringify(request)).digest("hex"), commit: request.commit,
    repository: request.repository, host: "fixture", directory: "/tmp/vibe-lane-results-abc123",
    lanes: [{ ...result, privateStreams: { stdout: stream, stderr: stream } }] };
  const verdict = parseValidationResult(outcomeLine(encodeOutcomes(machine)), request, { managedHost: true, outcomeTransport: MACHINE_OUTCOMES });
  assert.equal(verdict.passed, false);
  assert.equal(verdict.lanes[0].exitCode, null);
  assert.equal(verdict.lanes[0].notRun, result.notRun);
  assert.throws(() => encodeOutcomes({ ...machine, lanes: [{ ...machine.lanes[0], exitCode: 0 }] }), /interrupted managed lane/);
});

test("a stopped runner cannot restart and recovery keeps only its original completed results", (t) => {
  const { root } = fixture(t);
  const runner = path.join(root, "runner.mjs");
  const lanes = [{ name: "done" }, { name: "killed" }, { name: "waiting" }];
  claimManagedPhase(runner, "lanes", 42);
  recordManagedLaneStart(root, "done");
  recordManagedLaneEnd(root, { name: "done", exitCode: 0 });
  recordManagedLaneStart(root, "killed");
  assert.throws(() => claimInterruptedReport(runner, () => true), /may still be running/);
  assert.throws(() => claimManagedPhase(runner, "lanes", 43), /Never kill or restart a started lane/);
  claimInterruptedReport(runner, (pid) => { assert.equal(pid, 42); return false; });
  assert.deepEqual(interruptedManagedLanes(root, lanes, []).map(({ exitCode, notRun }) => [exitCode, notRun]), [
    [0, undefined], [null, "the managed lane was killed or interrupted before it completed"],
    [null, "the managed runner stopped before this lane started"],
  ]);
  assert.throws(() => claimManagedPhase(runner, "lanes", 43), /already started/);
});

test("one containerized web lane forwards all selected specs to one pnpm invocation", (t) => {
  const f = fixture(t);
  f.command("pnpm", "printf 'invocation\\n'; printf '%s\\n' \"$@\"");
  const specs = ["e2e/small.spec.ts", "checks/other.spec.ts"];
  for (const selection of [
    specs,
    [...specs, "--grep-invert", "@quarantine"],
    ["--project=local-trusted", ...specs, "--grep-invert", "@quarantine"],
    [...specs, "--project=local-trusted", "--grep-invert", "@quarantine"],
  ]) {
    const args = ["e2e:containerized", "--", ...selection];
    const lanes = validationLanes(f.request(`pnpm ${args.join(" ")}`)).lanes.filter(lane => lane.containerPnpm);
    assert.equal(lanes.length, 1);
    const result = f.run(lanes[0].cloudE2E);
    assert.equal(result.status, 0, result.stderr);
    const log = /^exit=0 log=(.+)$/m.exec(result.stdout)?.[1];
    assert.ok(log, result.stdout);
    t.after(() => rmSync(path.dirname(log), { recursive: true, force: true }));
    assert.equal(readFileSync(log, "utf8"), ["invocation", ...args, ""].join("\n"));
  }
});

test("the containerized group refuses unsafe arguments and checks every spec against the commit", (t) => {
  const f = fixture(t);
  const prefix = "pnpm e2e:containerized --";
  for (const selection of [
    "e2e/small.spec.ts ../other.spec.ts",
    "e2e/small.spec.ts --headed",
    "e2e/small.spec.ts --grep-invert",
    "e2e/small.spec.ts --grep-invert @quarantine --grep-invert @quarantine",
    "e2e/small.spec.ts --list",
    "e2e/small.spec.ts e2e/checks/other.spec.ts; pwd",
  ]) {
    assert.throws(() => validationLanes(f.request(`${prefix} ${selection}`)), selection);
  }
  assert.throws(() => validationLanes(f.request(`${prefix} e2e/small.spec.ts e2e/missing.spec.ts --grep-invert @quarantine`)),
    /required pnpm script or spec missing from the exact commit/);
});

test("web lanes consume the exact committed workflow's selection variables and Playwright selection arguments", (t) => {
  const f = fixture(t);
  const { worktree } = f.request(web);
  const workflow = path.join(worktree, ".github/workflows/e2e-test.yml");
  writeFileSync(workflow, [
    "jobs:", "  e2e:", "    env:", "      E2E_SMOKE_TAG: '@smoke'", "      E2E_CHANGED_SPECS: ''",
    "      E2E_QUARANTINE_TAG: '@quarantine'", "      E2E_QUARANTINE_SIGNAL_PASS: '0'", "",
  ].join("\n"));
  writeFileSync(path.join(worktree, ".github/workflows/e2e-nightly.yml"),
    "jobs:\n  nightly:\n    env:\n      E2E_SHARD: 1/3\n      E2E_QUARANTINE_ON_GATE_FAILURE: '1'\n");
  git(worktree, ["add", ".github"], f.home);
  git(worktree, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "CI lane selection"], f.home);
  const read = file => readFileSync(path.join(worktree, file), "utf8");
  const smoke = "E2E_SMOKE_TAG='@smoke' E2E_CHANGED_SPECS='e2e/small.spec.ts' E2E_QUARANTINE_TAG='@quarantine' E2E_QUARANTINE_SIGNAL_PASS=0 e2e/run-containerized.sh";
  const nightly = "E2E_SHARD=2/3 E2E_QUARANTINE_ON_GATE_FAILURE=1 e2e/run-containerized.sh --no-build";
  const rerun = "e2e/run-containerized.sh -- e2e/small.spec.ts --grep-invert @quarantine";
  for (const [command, argv] of [
    [smoke, ["env", "E2E_SMOKE_TAG=@smoke", "E2E_CHANGED_SPECS=e2e/small.spec.ts", "E2E_QUARANTINE_TAG=@quarantine", "E2E_QUARANTINE_SIGNAL_PASS=0", "e2e/run-containerized.sh"]],
    [nightly, ["env", "E2E_SHARD=2/3", "E2E_QUARANTINE_ON_GATE_FAILURE=1", "e2e/run-containerized.sh", "--no-build"]],
    [rerun, rerun.split(" ")],
    ["pnpm e2e:containerized -- --project=web --project app --shard=2/3",
      ["pnpm", "e2e:containerized", "--", "--project=web", "--project", "app", "--shard=2/3"]],
  ]) {
    assert.deepEqual(webContainerArgv(command, read, cloudRecipe), argv);
    assert.deepEqual(managedWebContainerCommand(command, read, cloudRecipe)[1].slice(3), argv);
    const resolved = f.request(command);
    resolved.commit = git(worktree, ["rev-parse", "HEAD"], f.home);
    assert.ok(validationLanes(resolved).lanes[0].prerequisites.capabilities.includes("dockerBootstrap"));
  }
  assert.equal(webContainerArgv("E2E_SHARD=1/3 e2e/run-containerized.sh", file => {
    if (file.includes("nightly")) throw new Error("missing workflow");
    return read(file);
  }, cloudRecipe), null);
  assert.equal(webContainerArgv(nightly, read), null);
  assert.deepEqual(webContainerArgv(rerun, read), rerun.split(" "));
});

test("the container wrapper writes its own summary into the lane's stream file, so an unredirected backgrounded lane still yields its record", async (t) => {
  const { mkdtempSync } = await import("node:fs");
  const { retainedContainerStream } = await import("./cloud-outcome-writer.mjs");
  const f = fixture(t);
  f.command("pnpm", "printf 'spec output'; exit 0");
  const lanes = validationLanes(f.request("pnpm e2e:containerized -- --project=local-trusted e2e/small.spec.ts")).lanes;
  const index = lanes.length - 1;
  assert.doesNotMatch(lanes[index].cloudE2E, /__VIBE_LANE_INDEX__/, "the final lane position replaces the placeholder");
  const d = mkdtempSync("/tmp/vibe-lane-results-");
  t.after(() => rmSync(d, { recursive: true, force: true }));
  const result = f.run(`d=${d}; ${lanes[index].cloudE2E}`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "", "with the stream directory set, the summary goes to the lane's own file");
  assert.match(result.stderr, /^started exit-file=\/tmp\/vibe-lane\.\w{8}\/exit summary=/);
  const summary = readFileSync(path.join(d, `${index}.stdout`), "utf8");
  assert.match(summary, /^started log=(\/tmp\/vibe-lane\.\w{8})\/output\.log exit-file=\1\/exit\nexit=0 log=\1\/output\.log\n$/);
  t.after(() => rmSync(path.dirname(/log=(\S+)/.exec(summary)[1]), { recursive: true, force: true }));
  assert.match(readFileSync(retainedContainerStream(d, index, 0).file, "utf8"), /spec output/);
  const outside = f.run(lanes[index].cloudE2E);
  assert.match(outside.stdout, /^started log=.+\nexit=0 log=.+\n$/, "without a stream directory it prints the summary as before");
  t.after(() => rmSync(path.dirname(/exit=0 log=(\S+)/.exec(outside.stdout)[1]), { recursive: true, force: true }));
});

test("ISS-14476 a managed host plan carries the shipped reporter, and the brief never asks the agent to run or redirect it", (t) => {
  const f = fixture(t);
  const tool = { commit: "a".repeat(40), ref: "refs/heads/vibe-proof" };
  const managed = { tool, affected: [] };
  const artifact = { kind: "validation-outcomes", branch: "vibe-validation-results/fixture-run", path: ".vibe-validation-outcomes-0123456789abcdef.json" };
  for (const request of [f.request("pnpm docker:ensure"), { ...f.request("pnpm docker:ensure"), resultArtifact: artifact }]) {
    const brief = validationBrief(request, managed);
    const plan = readHostPlan(brief);
    assert.equal(plan.reporter.tool, tool.commit);
    assert.match(plan.reporter.root, /^plugins\/vibe/);
    assert.ok(plan.reporter.files.includes("cloud-outcome-writer.mjs"));
    // The agent copies the plan by hand: it carries no long opaque token (a 715-character spec lost the plan's last brace).
    assert.doesNotMatch(JSON.stringify(plan), /[A-Za-z0-9+/_=-]{120,}/);
    assert.deepEqual(hostOutcomeSpec(plan), outcomeSpec(request, validationLanes(request).lanes, plan.reporter.key, true),
      "the runner rebuilds exactly the writer identity the local importer expects");
    assert.deepEqual([plan.reporter.repository, plan.reporter.artifact ?? null], [request.repository, request.resultArtifact ?? null]);
    assert.doesNotMatch(brief, /Install the shipped machine reporter|vibe-outcomes-[a-f0-9]{16}\/cloud-outcome-writer\.mjs/, "the agent installs and runs no reporter");
    assert.match(brief, /The managed runner runs the shipped reporter itself after its lanes[.,].*Do not run a reporter yourself/);
  }
});

function desktopMutationRequest(t) {
  const f = fixture(t);
  const request = f.request(desktop);
  const title = "opens the shelf";
  writeFileSync(path.join(request.worktree, desktopPath), `test(${JSON.stringify(title)}, () => {});\n`);
  git(request.worktree, ["commit", "-am", "add selected fixture case"], f.home);
  const commit = git(request.worktree, ["rev-parse", "HEAD"], f.home);
  const tree = git(request.worktree, ["rev-parse", "HEAD^{tree}"], f.home);
  return { ...request, repository: "example/pottery", commit, maxWallMs: 3_500_000,
    runtimeTool: webHost.tool,
    lanes: [{ name: "desktop-case", command: desktop, expectedMinutes: 50,
      mutationProof: { binding: { sessionId: "fixture-lead", head: commit, tree },
        case: { path: desktopPath, case: title, command: desktop, timeoutSeconds: 1100 } } }] };
}

test("direct lane selection refuses two committed Desktop workflows", (t) => {
  const f = fixture(t);
  const request = f.request(desktop);
  const context = {
    readCommitted: file => git(request.worktree, ["show", `${request.commit}:${file}`], f.home),
  };
  const shelf = { name: "shelf", command: desktop };
  const drawer = { name: "drawer", command: desktop.replace("approved.spec.ts", "second.spec.ts") };
  const [single] = directValidationLanes({ ...request, lanes: [shelf] }, context);
  assert.ok(single.cloudE2E, "the workflow must resolve before checking its budget");
  assert.throws(() => directValidationLanes({ ...request, lanes: [shelf, drawer] }, context),
    /Desktop lanes shelf, drawer .*each lane in its own request/);
});

test("ISS-16211 AC-10 a plain Desktop lane's brief carries the time its request expects", (t) => {
  const request = { ...fixture(t).request(desktop), repository: "example/pottery" };
  const planned = expectedMinutes => {
    const brief = validationBrief({ ...request, lanes: request.lanes.map(lane => ({ ...lane, expectedMinutes })) });
    return JSON.parse(Buffer.from(/ --desktop (\S+)/.exec(brief)[1], "base64url").toString("utf8")).at(-1).desktopSeconds;
  };
  assert.deepEqual([undefined, 5, 15, 60].map(planned), [510, 510, 900, 2310]);
});

test("the Desktop brief publishes from the second of two budgeted tool calls", (t) => {
  const request = desktopMutationRequest(t);
  const { lanes } = validationLanes(request);
  assert.deepEqual(lanes.map(lane => lane.desktopMutationBudget), [[1900, 1100]]);
  const compact = { install: "node setup.mjs", reporter: 'node report.mjs "$d"' };
  const brief = outcomeInstruction(request, lanes, "a".repeat(64), null, compact, false, undefined, true);
  assert.match(brief, /separate Bash tool calls.*Wait for the mutant call to finish.*second call publishes/);
  assert.deepEqual(brief.split("\n").filter(line => line.startsWith("node report.mjs ")).map(line => line.split(" ").at(-1)),
    ["mutant", "restored"]);
});

test("ISS-16226 AC-96: both Desktop briefs keep the session waiting past 10 minutes with the lanes' own rule", (t) => {
  const split = desktopMutationRequest(t);
  const plain = { ...fixture(t).request(desktop), repository: "example/pottery" };
  const waiting = /The Bash tool stops waiting after 10 minutes.*?never start the lane again\./.exec(LANE_DISCIPLINE)[0]
    .replaceAll("a lane", "a command").replaceAll("the lane", "the command");
  for (const request of [split, plain]) {
    const brief = validationBrief(request);
    // cse_01H58iagUF3rSYWsg2fPG9zr moved to the background at 600 seconds, promised a later report and published nothing.
    assert.ok(brief.includes("Never end your turn before the last command has exited and printed its result line. " + waiting));
    assert.ok(brief.indexOf(waiting) < brief.indexOf(" --desktop "), "the rule comes before the command");
  }
});

test("a Desktop mutation whose executions fill the request wall time is refused", (t) => {
  const request = desktopMutationRequest(t);
  assert.throws(() => validationLanes({ ...request, maxWallMs: 3_000_000 }),
    /Desktop mutation declares 3000 seconds; the request wall time is 3000 seconds.*launch and publish/);
});

const EDITION = path.resolve(import.meta.dirname, "../../../../vibe-closedloop/lib");

/**
 * A Desktop proof from its request to its published result: the shipped lanes, brief commands, reporter and runner. The
 * Linux tools, the pinned tool's folder and the application's own test run are local stand-ins. `output` is what a
 * passing run prints before its count, and a `blind` test passes with the mutant too.
 */
function publishedDesktopProof(t, { title = "opens the shelf", output = "", blind = false } = {}) {
  const f = fixture(t);
  const base = f.request(desktop);
  const lead = base.worktree;
  const run = (...args) => git(lead, args, f.home);
  const target = "apps/desktop/src/shelf.mjs";
  run("checkout", "--quiet", "-b", "vibe/shelf");
  mkdirSync(path.dirname(path.join(lead, target)), { recursive: true });
  writeFileSync(path.join(lead, target), "export const open = true;\n");
  writeFileSync(path.join(lead, desktopPath), `test(${JSON.stringify(title)}, () => {});\n`);
  run("add", "--all");
  run("commit", "--quiet", "-m", "add the shelf");
  run("push", "--quiet", "origin", "HEAD");
  writeFileSync(path.join(run("rev-parse", "--absolute-git-dir"), "vibe-session.json"),
    JSON.stringify({ status: "active", slug: "shelf", baseCommit: base.commit }));
  const [commit, tree] = run("rev-parse", "HEAD", "HEAD^{tree}").split("\n");
  const spec = { path: desktopPath, case: title, target, mutation: "a closed shelf", find: "open = true", replace: "open = false",
    command: desktop, grant: "tests-required", requestId: "r1-build", timeoutSeconds: 1100 };
  const subject = { ...base, commit, maxWallMs: 3_500_000, runtimeTool: webHost.tool, lanes: [{ name: "desktop-case", command: desktop,
    expectedMinutes: 50, mutationProof: { binding: { sessionId: "shelf", head: commit, tree }, base: base.commit, case: spec } }] };
  const requestKey = createHash("sha256").update(JSON.stringify(subject)).digest("hex");
  const request = { ...subject, resultArtifact: { kind: "validation-outcomes", branch: `vibe-validation-results/${requestKey.slice(0, 12)}`,
    path: `.vibe-validation-outcomes-${requestKey.slice(0, 16)}.json` } };

  const cloud = path.join(f.root, "cloud");
  git(f.root, ["clone", "--quiet", f.origin, cloud], f.home);
  git(cloud, ["checkout", "--quiet", "--detach", commit], f.home);
  git(cloud, ["remote", "set-url", "origin", `https://github.com/${request.repository}.git`], f.home);
  cloudSessionTools(f.bin, { origin: f.origin, repository: request.repository });
  f.command("uname", "echo Linux");
  for (const tool of ["Xvfb", "xauth", "sudo"]) f.command(tool, "exit 0");
  f.command("gnome-keyring-daemon", "cat >/dev/null");
  f.command("xvfb-run", 'while [ "$1" != pnpm ]; do shift; done; exec "$@"');
  const printed = path.join(f.root, "printed");
  writeFileSync(printed, output);
  f.command("pnpm", `case "$*" in *test:e2e*) ;; *) exit 0 ;; esac
echo "Running 1 test using 1 worker"
if ${blind ? "false" : "grep -q 'open = false' src/shelf.mjs"}; then
  echo '  ✘  1 [electron] › test/e2e/approved.spec.ts:1:1 › ${title} (1ms)'; exit 1
fi
cat "${printed}"
echo "  1 passed"`);
  const lanes = validationLanes(request).lanes.map(({ desktopMutationSetup: _pinned, ...lane }) => lane.desktopMutation
    ? { ...lane, cloudE2E: lane.cloudE2E.replace(/^node \S+(?=\/lib\/vibe\/)/, `node ${path.dirname(EDITION)}`) } : lane);
  const encoded = Buffer.from(JSON.stringify(outcomeSpec(request, lanes, requestKey, false))).toString("base64url");
  const reporter = `node ${EDITION}/vibe/scripts/cloud-outcome-writer.mjs ${encoded}`;
  const calls = outcomeInstruction(request, lanes, requestKey, null, { install: "true", reporter: `${reporter} "$d"` }, false, undefined, true)
    .split("\n").filter(line => line.startsWith(reporter));
  assert.deepEqual(calls.map(line => line.split(" ").at(-1)), ["mutant", "restored"]);
  const linux = "data:text/javascript," + encodeURIComponent('Object.defineProperty(process, "platform", { value: "linux" })');
  const log = calls.map((call) => {
    const result = spawnSync("/bin/bash", ["-c", call], { cwd: cloud, encoding: "utf8", timeout: 60_000,
      env: { ...process.env, CLAUDE_CODE_REMOTE: "true", TMPDIR: f.root, NODE_OPTIONS: `--import=${linux}`, PATH: f.bin + ":" + process.env.PATH } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout + result.stderr;
  }).join("\n");
  const validate = (options) => {
    const report = parseValidationResult(log, request, { requestKey, streamDirectory: path.join(f.root, "streams"), ...options });
    return { report, lane: report.lanes.at(-1) };
  };
  const importProof = (file) => {
    const cases = path.join(f.root, "cases.json");
    writeFileSync(cases, JSON.stringify({ cases: [spec], base: base.commit }));
    const result = spawnSync(process.execPath, [`${EDITION}/handoff/scripts/proof-receipts.mjs`, "import-mutation",
      "--worktree", lead, "--cases", cases, "--from", file], { encoding: "utf8" });
    return JSON.parse(result.stdout);
  };
  return { request, requestKey, spec, lead, validate, importProof };
}

test("ISS-16226 AC-102: a Desktop proof's published record comes back whole and imports into the lead worktree", (t) => {
  // The filter takes "token: shelf" in this title for a secret, and the record's "authoring" for a secret's name.
  const proof = publishedDesktopProof(t, { title: "keeps the auth token: shelf key" });
  const { report, lane } = proof.validate();
  assert.equal(report.passed, true, JSON.stringify(lane));
  const published = readFileSync(lane.streamAttachments.stdout.file, "utf8");
  assert.match(published, /"authoring":\{"requestId":"r1-build"/);
  assert.match(published, /auth token: ?<redacted>/, "the filter still ran on the record's text");
  assert.equal(lane.mutationProof.outcome, "killed");
  assert.deepEqual(proof.importProof(lane.mutationProof.file), { ok: true, result: { imported: 1 } });
  assert.deepEqual(readProofReceipt(proof.lead).mutationLog.map(({ case: name, outcome }) => [name, outcome]), [[proof.spec.case, "killed"]]);
});

/** Validation of the same published result with its mutation record's line changed, as a damaged publication returns it. */
const damaged = (change) => ({ artifactReader: (...args) => {
  const artifact = readValidationArtifact(...args);
  const entry = Object.values(artifact.result.streams).at(-1).stdout;
  const data = Buffer.from(change(Buffer.from(entry.data, "base64").toString("utf8")));
  Object.assign(entry, { data: data.toString("base64"), sha256: createHash("sha256").update(data).digest("hex"), redacted: true });
  return artifact;
} });

test("ISS-16226 AC-102: a mutation record that is missing or damaged is not a pass", (t) => {
  const proof = publishedDesktopProof(t);
  for (const [change, problem] of [
    // The shape cse_01H58iadjG7CSy5HDvogGqyA returned.
    [text => text.replaceAll(/"authoring":\S+/g, '"authoring":<redacted>'), "the returned mutation proof record is not readable JSON, so it can't be imported"],
    [text => text.replace("VIBE_MUTATION_PROOF_END", ""), "the run returned no complete mutation proof record"],
    [() => "", "the run returned no complete mutation proof record"],
    [text => text.replace('"outcome":"killed"', '"outcome":"unattributed"'), /tampered mutation/],
  ]) {
    const { report, lane } = proof.validate(damaged(change));
    assert.deepEqual([report.passed, lane.passed, lane.exitCode], [false, false, 0]);
    (typeof problem === "string" ? assert.equal : assert.match)(lane.firstError, problem);
    assert.deepEqual(lane.mutationProof, { problem: lane.firstError }, "no file is offered for import");
  }
  assert.equal(proof.validate().report.passed, true, "the undamaged result passes");
  const { resultArtifact: _published, ...request } = proof.request;
  const text = "VIBE_VALIDATION_RESULT " + JSON.stringify({ commit: request.commit, status: [],
    provenance: { host: "worker", remote: "true", origin: `https://github.com/${request.repository}`, commit: request.commit },
    lanes: validationLanes(request).lanes.map(({ name }) => ({ name, exitCode: 0 })) });
  const typed = parseValidationResult(text, request);
  assert.deepEqual([typed.passed, typed.lanes.map(({ passed }) => passed).indexOf(false), typed.lanes.at(-1).firstError],
    [false, typed.lanes.length - 1, "the run returned no complete mutation proof record"], "a typed report carries no record");
});

test("ISS-16226 AC-102: a secret in a mutation record is removed, and the result and the import both say so", (t) => {
  const token = "ghp_" + "a1B2".repeat(9);
  const proof = publishedDesktopProof(t, { output: `signed in with ${token}\n` });
  const { report, lane } = proof.validate();
  const removed = "the mutation proof record had a secret removed when it was published, so its checksums no longer match and it can't be imported";
  assert.deepEqual([report.passed, lane.passed, lane.firstError], [false, false, removed]);
  const returned = readFileSync(lane.streamAttachments.stdout.file, "utf8");
  assert.doesNotMatch(returned, new RegExp(token));
  const record = returned.split("\n").find(line => line.startsWith("{"));
  assert.match(JSON.parse(record).mutationLog[0].observedRestore, /signed in with <redacted>\n/);
  const file = path.join(path.dirname(lane.streamAttachments.stdout.file), "record.json");
  writeFileSync(file, record);
  assert.deepEqual(proof.importProof(file), { ok: false, error: removed });
  assert.deepEqual(readProofReceipt(proof.lead).mutationLog, []);
});

test("ISS-16226 AC-102: a mutant the test did not kill is named as the lane's failure, and its record imports", (t) => {
  const proof = publishedDesktopProof(t, { blind: true });
  const { report, lane } = proof.validate();
  assert.deepEqual([report.passed, lane.passed, lane.firstError], [false, false, "the mutation proof's outcome is survived, not killed"]);
  assert.equal(lane.mutationProof.outcome, "survived");
  assert.deepEqual(proof.importProof(lane.mutationProof.file), { ok: true, result: { imported: 1 } });
});
