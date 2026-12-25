// Starts two medium lanes together, many times and several pairs at once, and says for each refusal what the check read.
// node run.mjs --check <pairs> --lane <pairs> --at-once <pairs> --seconds <budget for each kind>
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { fleetLaneInvocation } from "../../plugins/vibe/skills/vibe/scripts/pre-pr-lanes.mjs";
import { git } from "../../plugins/vibe/skills/vibe/scripts/test-fixtures.mjs";
import { vibeCore } from "../../plugins/vibe/shared/vibe-core.mjs";

const { sourceIdentity } = await vibeCore("lib/vibe/scripts/tested-head.mjs");
const { values } = parseArgs({ options: { check: { type: "string", default: "2000" }, lane: { type: "string", default: "400" },
  "at-once": { type: "string", default: "6" }, out: { type: "string" }, seconds: { type: "string", default: "240" } } });
const execute = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const plugin = path.resolve(here, "../../plugins/vibe");
const slot = path.join(plugin, "skills/fleet-orchestrator/scripts/slot-lock.sh");
const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "slot-admission-repro-")));
const home = path.join(root, "home");
mkdirSync(home);
const { NODE_OPTIONS: _options, ...ambient } = process.env;
const names = ["one", "two"];
const failures = [];
const summaries = [];

/** The part of the check that said no, from what it read. */
function refusedBy(trace) {
  if (!trace) return "no-trace";
  const walk = trace.calls.find(({ target }) => /args=/.test(target));
  if (!walk) return "ps-not-run";
  if (walk.error) return "ps-error";
  if (!/slot-lock\.sh/.test(walk.value)) return "ps-text";
  const list = trace.calls.find(({ call }) => call === "readdirSync");
  if (!list || list.error) return "slot-list-error";
  const held = trace.calls.find(({ target, value }) => /\/pid$/.test(target) && Number(value) === trace.ppid);
  if (!held) return list.value.length < 2 ? "slot-missing-from-list" : "slot-pid-record";
  const birth = trace.calls.find(({ target }) => target === held.target.replace(/pid$/, "process-start"));
  const stat = trace.calls.find(({ target }) => target === `/proc/${trace.ppid}/stat`);
  if (!birth || birth.error || !birth.value.trim()) return "slot-birth-record";
  if (!stat || stat.error || !stat.value.includes(` ${birth.value.trim().replace("linux-ticks:", "")} `)) return "birth-identity";
  return "checkout-path";
}

function prepare(column) {
  return names.map((name, index) => {
    const base = path.join(root, `column-${column}`);
    const worktree = path.join(base, name);
    mkdirSync(base, { recursive: true });
    git(root, ["init", "--quiet", "--initial-branch=main", worktree], home);
    const mine = path.join(base, `${name}-started`);
    const peer = path.join(base, `${names[1 - index]}-started`);
    writeFileSync(path.join(worktree, "fixture.test.mjs"), `
      import { existsSync, writeFileSync } from "node:fs";
      import { setTimeout as sleep } from "node:timers/promises";
      writeFileSync(${JSON.stringify(mine)}, "");
      const deadline = Date.now() + 8000;
      while (!existsSync(${JSON.stringify(peer)})) {
        if (Date.now() >= deadline) throw Error("the other lane did not reach its check");
        await sleep(15);
      }
    `);
    git(worktree, ["add", "fixture.test.mjs"], home);
    git(worktree, ["commit", "--quiet", "-m", `Lane ${name}`], home);
    const call = fleetLaneInvocation({ worktree, command: "node --test fixture.test.mjs", "fleet-where": "local",
      "fleet-orch": root, "fleet-owner": name }, sourceIdentity(worktree));
    const payload = call.args.slice(call.args.indexOf("--installed-plugin-script") + 2);
    return { name, worktree, mine, peer, commands: {
      check: [path.join(here, "check-worker.mjs"), mine, peer],
      lane: [path.join(plugin, "skills/vibe/scripts/lane-run-witness.mjs"), ...payload],
    } };
  });
}

async function pair(kind, column, lanes, round) {
  const scratch = path.join(root, `${kind}-${column}-${round}`);
  const locks = `${scratch}-locks`;
  mkdirSync(scratch);
  for (const { mine } of lanes) rmSync(mine, { force: true });
  const results = await Promise.all(lanes.map(async ({ name, worktree, commands }) => {
    const env = { ...ambient, HOME: home, SLOT_LOCK_DIR: locks, ADMISSION_TRACE_DIR: scratch, ADMISSION_TRACE_NAME: name,
      NODE_OPTIONS: `--import ${path.join(here, "trace.mjs")}` };
    let stderr = "", error = null;
    try {
      ({ stderr } = await execute("bash", [slot, "--slots", "2", "--wait-seconds", "0", "medium", name, process.execPath, ...commands[kind]],
        { cwd: worktree, env, timeout: 20_000, maxBuffer: 8 * 1024 * 1024 }));
    } catch (failure) { stderr = failure.stderr ?? ""; error = String(failure.message).slice(-300); }
    return { name, error, refused: /FLEET_LANE_UNADMITTED/.test(stderr), warning: /Warning \[FLEET_LANE_UNADMITTED\].*/.exec(stderr)?.[0] ?? null };
  }));
  const bad = results.filter(({ refused, error }) => refused || error);
  for (const { name, error, refused, warning } of bad) {
    let trace = null;
    try { trace = JSON.parse(readFileSync(path.join(scratch, `${name}.json`), "utf8")); } catch { /* reported as null */ }
    const part = refused ? refusedBy(trace) : "other-error";
    failures.push({ kind, pair: `${column}.${round}`, lane: name, part, warning, error, trace });
    console.log(`${refused ? "REFUSED" : "ERROR"} by ${part}: ${kind} pair ${column}.${round} ${name}`);
  }
  rmSync(scratch, { recursive: true, force: true });
  rmSync(locks, { recursive: true, force: true });
  return { refused: bad.filter(item => item.refused).length, errors: bad.filter(item => !item.refused).length };
}

const atOnce = Number(values["at-once"]);
const columns = Array.from({ length: atOnce }, (_, column) => prepare(column));
let refusals = 0;
for (const kind of ["check", "lane"]) {
  const wanted = Number(values[kind]);
  const began = Date.now();
  let started = 0, done = 0, refused = 0, errors = 0;
  await Promise.all(columns.map(async (lanes, column) => {
    while (started < wanted && Date.now() - began < Number(values.seconds) * 1000) {
      started += 1;
      const result = await pair(kind, column, lanes, started);
      done += 1; refused += result.refused; errors += result.errors;
    }
  }));
  refusals += refused;
  summaries.push({ kind, pairs: done, refused, errors });
  console.log(`SUMMARY ${kind}: ${done} pairs of ${wanted}, ${refused} refused lanes, ${errors} other errors, ${Math.round((Date.now() - began) / 1000)} s, ${atOnce} pairs at once, ${os.availableParallelism()} cores, node ${process.version}, ${os.release()}`);
}
rmSync(root, { recursive: true, force: true });
const parts = Object.entries(Object.groupBy(failures, ({ part }) => part)).map(([part, list]) => `${part}=${list.length}`).join(" ");
writeFileSync(values.out ?? path.join(here, "result.json"), `${JSON.stringify({ summaries, failures: failures.slice(0, 30) }, null, 1)}\n`);
console.log(`RESULT ${summaries.map(({ kind, pairs, refused, errors }) => `${kind} ${pairs} pairs ${refused} refused ${errors} errors`).join("; ")}; ${parts || "none"}`);
process.exitCode = refusals ? 1 : 0;
