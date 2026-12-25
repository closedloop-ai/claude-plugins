// `fleet.sh cloud session turn` with no tracker connected: the brief's reference reaches the session, the board and
// the cloud request. Every step is the real script; only the provider call is a stand-in.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fleetCloudWriter } from "./fleet-cloud-writer.mjs";
import { briefTicket, briefTickets } from "./writer-launch.mjs";
import { CODE_ONLY, fixture } from "./writer-placement-test-fixture.mjs";
import { git, gitEnv, makeCheckout } from "../../vibe/scripts/test-fixtures.mjs";
import { readSessionRecord } from "../../../lib/vibe/scripts/session-record.mjs";

for (const name of ["CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"]) delete process.env[name];

const REMOTE = "https://github.com/acme/widgets.git";
const TRACKER = "https://tracker.example.test/acme/issue";
const cases = [
  { name: "a key", header: "ENG-1 Fix the widget", ticket: "ENG-1" },
  { name: "a number", header: "#4 Fix the widget", ticket: "#4" },
  { name: "a link", header: `${TRACKER}/4, fix the widget`, ticket: `${TRACKER}/4` },
  { name: "a link that holds a key", header: `${TRACKER}/ENG-1/fix`, ticket: "ENG-1" },
  { name: "a link the session already recorded", header: `${TRACKER}/ENG-1/fix`, recorded: `${TRACKER}/ENG-1/fix`, ticket: `${TRACKER}/ENG-1/fix` },
];

for (const { name, header, recorded, ticket } of cases) {
  test(`with no tracker connected a fleet cloud turn takes ${name}`, async t => {
    const { dir } = fixture(t);
    const home = path.join(dir, "home");
    const checkout = path.join(home, "checkout");
    const { origin } = makeCheckout({ root: dir, home, checkout, remoteUrl: REMOTE, files: { "widget.test.mjs": "\n" } });
    const worktree = path.join(checkout, ".claude", "worktrees", "vibe-widget");
    const env = { ...gitEnv(home), CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" };
    const script = (relative, args) => {
      const run = spawnSync(process.execPath, [fileURLToPath(new URL(relative, import.meta.url)), ...args], { env, cwd: dir, encoding: "utf8" });
      if (run.status !== 0) throw Object.assign(new Error(`${relative} exited ${run.status}`), { stdout: run.stdout, stderr: run.stderr });
      return run.stdout;
    };
    const operator = { id: "operator", email: ["operator", "example.test"].join("@"), name: "Test Operator" };
    if (recorded) script("../../vibe/scripts/vibe-sessions.mjs", ["new", "--repo", checkout, "--slug", "widget", "--summary", "Fix the widget",
      "--ticket", recorded, "--operator-id", operator.id, "--operator-email", operator.email, "--operator-name", operator.name]);
    const cloud = { reservedVersion: "1.2.3", operator, evidence: { validationCommands: ["node --test widget.test.mjs"], validationSources: ["widget.test.mjs"] },
      specCard: { version: 1, source: ticket, criteria: [{ id: "AC-1", text: "Fix the widget.", source: ticket, evidence: "test" }],
        plan: { summary: "Fix it", ownerFiles: ["widget.txt"] } } };
    const prompt = path.join(dir, "brief.md");
    writeFileSync(prompt, `$vibe ${header}\nKeep /private/notes local.\nPlacement: ${JSON.stringify(CODE_ONLY)}\nCloud request: ${JSON.stringify(cloud)}\n`);

    const requests = [];
    const advisories = [];
    const turn = () => fleetCloudWriter(dir, "turn", "sample", "claude", ["--prompt-file", prompt, "--cwd", worktree], {
      advisory: row => advisories.push(row),
      run(relative, args) {
        if (args[0] !== "dispatch") return script(relative, args);
        // The fixture's local mirror served the session's fetch; the request names the GitHub repository.
        git(checkout, ["config", "--replace-all", `url.${origin}.insteadOf`, "unused:"], home);
        requests.push(JSON.parse(readFileSync(args.at(-1), "utf8")));
        const { brief } = JSON.parse(script(relative, ["brief", "--request", args.at(-1)]));
        assert.ok(brief.includes(`Work item: ${ticket}. Repository: acme/widgets.`), brief);
        return JSON.stringify({ provider: "claude", taskId: "task_fixture" });
      },
    });
    assert.deepEqual(await turn(), { provider: "claude", taskId: "task_fixture" }, JSON.stringify(advisories));
    assert.deepEqual(await turn(), { provider: "claude", taskId: "task_fixture" }, "a repeated turn finds the saved request");
    const [request] = requests;
    assert.equal(request.ticket, ticket);
    assert.deepEqual(request.placement, CODE_ONLY, "the board's placement for this work item reaches the request");
    assert.match(request.fleetBrief, /Keep <local path> local\./);
    if (ticket.startsWith("https:")) assert.ok(request.fleetBrief.startsWith(`$vibe ${ticket}`), request.fleetBrief);
    assert.equal(readSessionRecord(worktree).ticket, ticket);
    assert.equal(readSessionRecord(worktree).liveTicket, null);
  });
}

test("a brief with no tracker connected names its first reference, and prose with no reference names none", () => {
  assert.equal(briefTicket(`$vibe ${TRACKER}/4#note then ENG-1`), `${TRACKER}/4#note`);
  assert.deepEqual(briefTickets("$vibe ENG-1, #4 fix both"), ["ENG-1", "#4"]);
  assert.equal(briefTicket(`$vibe fix it as ${TRACKER}/4 says`), undefined);
});
