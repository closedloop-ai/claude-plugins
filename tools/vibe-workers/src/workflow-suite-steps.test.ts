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

// symphony-alpha's shape (.github/workflows/desktop-e2e-validation.yml, origin/main efafa0ae46): a workflow-level
// expression, and the suite step's shard expression beside its DESKTOP_E2E_WORKERS literal. OVERRIDDEN is a literal the
// job replaces with an expression: its workflow value is not what CI runs under, so it is dropped too.
const MIXED_ENV = `on: workflow_dispatch
env:
  TURBO_API: \${{ vars.TURBO_API }}
  WORKFLOW_ONLY: w
  LEVEL: workflow
  OVERRIDDEN: stale
jobs:
  desktop-e2e-validation:
    runs-on: linux_8_core_arm
    env:
      SMOKE: \${{ github.event_name }}
      LEVEL: job
      JOB_ONLY: 1
      OVERRIDDEN: \${{ github.sha }}
    steps:
      - name: Build
        run: pnpm build
        env:
          LEVEL: step
      - name: Cover
        run: mkdir -p coverage
        env:
          COVERAGE_DIR: \${{ runner.temp }}/coverage
          KEEP: "yes"
      - name: Empty
        run: echo empty
        env: \${{ fromJSON(vars.ALL) }}
      - name: Run Electron e2e
        working-directory: apps/desktop
        run: ${MARKER}
        env:
          DESKTOP_E2E_SHARD: \${{ matrix.shard }}/\${{ matrix.total }}
          DESKTOP_E2E_WORKERS: "4"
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

  it("drops only the expression values of an env, read workflow, then job, then step", () => {
    const plan = workflowSuiteSteps(MIXED_ENV, MARKER);
    expect(plan.before.map((step) => [step.name, step.env, step.skip])).toEqual([
      ["Build", { WORKFLOW_ONLY: "w", LEVEL: "step", JOB_ONLY: "1" }, null],
      ["Cover", { WORKFLOW_ONLY: "w", LEVEL: "job", JOB_ONLY: "1", KEEP: "yes" }, "its env needs GitHub expressions or secrets"],
      ["Empty", { WORKFLOW_ONLY: "w", LEVEL: "job", JOB_ONLY: "1" }, "its env needs GitHub expressions or secrets"],
    ]);
    expect(plan.suite.env).toEqual({ WORKFLOW_ONLY: "w", LEVEL: "job", JOB_ONLY: "1", DESKTOP_E2E_WORKERS: "4" });
    expect(plan.suite.skip).toBe("its env needs GitHub expressions or secrets");
  });

  it("binds a selected job/index and retains service, literal env and preparation separately from scheduling", () => {
    const example = `on: push
jobs:
  database:
    if: GITHUB_EXPRESSION
    outputs:
      value: GITHUB_EXPRESSION
    strategy: { matrix: { partition: [1, 2] } }
    services:
      postgres: { image: "postgres:16", ports: ["5432:5432"] }
      redis: { image: "redis:7", ports: ["6379:6379"] }
    steps:
      - uses: ./.github/actions/setup
      - run: pnpm prisma generate
      - if: GITHUB_EXPRESSION
        run: pnpm test:integration
        env:
          TEST_PG_HOST: localhost
          TEST_PG_PORT: 5432
          SKIP_VALUE: GITHUB_EXPRESSION
      - run: pnpm test:unit
        env:
          UNRELATED: GITHUB_EXPRESSION
`.replaceAll("GITHUB_EXPRESSION", "$" + "{{ context.unavailable }}");
    const plan = workflowSuiteSteps(example, { job: "database", index: 2 });
    expect(plan.services).toEqual({
      postgres: { image: "postgres:16", ports: ["5432:5432"] },
      redis: { image: "redis:7", ports: ["6379:6379"] },
    });
    expect(plan.usesServices).toBe(true);
    expect(plan.before.map(step => step.run)).toEqual(["pnpm prisma generate"]);
    expect(plan.suite.env).toEqual({ TEST_PG_HOST: "localhost", TEST_PG_PORT: "5432" });
    expect(plan.suite.omittedEnv).toEqual(["SKIP_VALUE"]);
    expect(plan.suite.conditional).toBe(true);
    expect(plan.suite.directSkip).toBeNull();
    expect(workflowSuiteSteps(example, { job: "database", index: 3 }).usesServices).toBe(false);
  });

  it("refuses a workflow with no suite job or more than one", () => {
    expect(() => workflowSuiteSteps("on: push\njobs: {}\n", MARKER)).toThrow(/no committed job/);
    const twice = `on: push\njobs:\n  a:\n    steps:\n      - run: ${JSON.stringify(MARKER)}\n  b:\n    steps:\n      - run: ${JSON.stringify(MARKER)}\n`;
    expect(() => workflowSuiteSteps(twice, MARKER)).toThrow(/more than one/);
  });
});
