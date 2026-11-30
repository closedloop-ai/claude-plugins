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

  it("refuses a workflow with no suite job or more than one", () => {
    expect(() => workflowSuiteSteps("on: push\njobs: {}\n", MARKER)).toThrow(/no committed job/);
    const twice = `on: push\njobs:\n  a:\n    steps:\n      - run: ${JSON.stringify(MARKER)}\n  b:\n    steps:\n      - run: ${JSON.stringify(MARKER)}\n`;
    expect(() => workflowSuiteSteps(twice, MARKER)).toThrow(/more than one/);
  });
});
