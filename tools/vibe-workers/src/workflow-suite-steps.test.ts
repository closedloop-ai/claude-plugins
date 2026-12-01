import { describe, expect, it } from "vitest";
import { workflowSuiteSteps } from "./workflow-lane-definitions.js";

const MARKER = 'xvfb-run -a --server-args="-screen 0 1920x1080x24" pnpm test:e2e';
const WORKFLOW = `name: Desktop E2E
on: pull_request
defaults:
  run:
    working-directory: apps/desktop
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - run: pnpm lint
  e2e:
    runs-on: ubuntu-latest
    env:
      CI_LEVEL: full
    steps:
      - uses: actions/checkout@v4
      - name: Install system packages
        run: sudo apt-get update && sudo apt-get install -y xvfb
      - name: Install
        run: pnpm install --frozen-lockfile
        working-directory: .
      - name: Verify Electron binary
        run: node -e "require('electron')"
      - name: Upload token
        run: echo \${{ secrets.TOKEN }}
      - name: Only on main
        if: github.ref == 'refs/heads/main'
        run: echo main
      - name: Build Desktop
        run: pnpm build
        env:
          NODE_ENV: production
      - name: Run suite
        run: |
          dbus-run-session -- bash -c '
            echo "" | gnome-keyring-daemon --unlock
            ${MARKER} -- --shard=\${{ matrix.shard }}
          '
      - name: After
        run: echo after
`;

// The pin step and the end of the apt step are copied from symphony-alpha's
// .github/workflows/desktop-e2e-validation.yml (origin/main 423ee503, lines 256-258 and 293-334), and the output block
// from its line 631-635; the GITHUB_PATH and GITHUB_STEP_SUMMARY rows cover the other two runner files.
const RUNNER_LAYOUT = `on: workflow_dispatch
jobs:
  desktop-e2e-validation:
    runs-on: linux_8_core_arm
    steps:
      # ISS-11337: the same store pin the queue tier's \`desktop-e2e\` uses.
      - name: Pin the pnpm store directory
        run: echo "pnpm_config_store_dir=\${HOME}/setup-pnpm/node_modules/.bin/store" >> "$GITHUB_ENV"

      - name: Install Electron runtime, display and keyring dependencies
        shell: bash
        run: |
          sudo timeout -k 30 600 apt-get \\
            -o DPkg::Lock::Timeout=600 \\
            -o Acquire::Retries=3 \\
            install -y --no-install-recommends \\
            "\${runtime_deps[@]}" \\
            xvfb gnome-keyring libsecret-1-0

      - name: Record the gate outcome
        run: |
          {
            echo "gate_outcome=\${outcome}"
            echo "shard_report=\${report}"
          } >> "$GITHUB_OUTPUT"
      - name: Add a tool directory
        run: echo "$HOME/.local/bin" >> "\${GITHUB_PATH}"
      - name: Summarize
        run: echo "done" >> $GITHUB_STEP_SUMMARY
      - name: Verify Electron binary install
        run: pnpm -C apps/desktop verify:electron-binary
      - name: Run Electron e2e
        working-directory: apps/desktop
        run: ${MARKER}
`;

describe("workflowSuiteSteps", () => {
  it("reads the suite job's run steps before the suite, as CI runs them, and names the ones the cloud skips", () => {
    const plan = workflowSuiteSteps(WORKFLOW, MARKER);
    expect(plan.job).toBe("e2e");
    expect(plan.before.map((step) => [step.name, step.directory, step.skip === null])).toEqual([
      ["Install system packages", "apps/desktop", false],
      ["Install", ".", true],
      ["Verify Electron binary", "apps/desktop", true],
      ["Upload token", "apps/desktop", false],
      ["Only on main", "apps/desktop", false],
      ["Build Desktop", "apps/desktop", true],
    ]);
    expect(plan.before[5]?.env).toEqual({ CI_LEVEL: "full", NODE_ENV: "production" });
    expect(plan.before[0]?.skip).toMatch(/apt/);
    expect(plan.before[3]?.skip).toMatch(/expressions or secrets/);
    expect(plan.before[4]?.skip).toMatch(/condition/);
    expect(plan.suite.run).toContain("gnome-keyring-daemon --unlock");
    expect(plan.suite.directory).toBe("apps/desktop");
  });

  it("skips a step that writes a GitHub runner file, and an apt install whose options sit on continuation lines", () => {
    const plan = workflowSuiteSteps(RUNNER_LAYOUT, MARKER);
    expect(plan.before.map((step) => [step.name, step.skip])).toEqual([
      ["Pin the pnpm store directory", "it writes GITHUB_ENV, a file only GitHub's runner reads"],
      ["Install Electron runtime, display and keyring dependencies", "it provisions the machine with apt, which the cloud setup script owns"],
      ["Record the gate outcome", "it writes GITHUB_OUTPUT, a file only GitHub's runner reads"],
      ["Add a tool directory", "it writes GITHUB_PATH, a file only GitHub's runner reads"],
      ["Summarize", "it writes GITHUB_STEP_SUMMARY, a file only GitHub's runner reads"],
      ["Verify Electron binary install", null],
    ]);
    expect(plan.suite.skip).toBeNull();
  });

  it("refuses a workflow with no suite job or more than one", () => {
    expect(() => workflowSuiteSteps("on: push\njobs: {}\n", MARKER)).toThrow(/no committed job/);
    const twice = `on: push\njobs:\n  a:\n    steps:\n      - run: ${JSON.stringify(MARKER)}\n  b:\n    steps:\n      - run: ${JSON.stringify(MARKER)}\n`;
    expect(() => workflowSuiteSteps(twice, MARKER)).toThrow(/more than one/);
  });
});
