import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { bindChat } from "../../../lib/fleet-orchestrator/scripts/chat-binding.mjs";
import { chatEnv, outsideChat, tempRoot } from "../../../lib/fleet-orchestrator/scripts/fleet-home-test-fixture.mjs";
import { settlementProblems } from "./rulings-check.mjs";

const MODULE = new URL("./ruling-evidence.mjs", import.meta.url).href;

/** Two programs, one registering `worktree`, and the ruling sources the gate reads for a checkout. */
function fleet(t) {
  const root = tempRoot(t);
  const home = path.join(root, "fleet");
  const repo = (name) => {
    const worktree = path.join(root, name);
    mkdirSync(worktree);
    execFileSync("git", ["init", "-q", worktree]);
    return worktree;
  };
  const worktree = repo("registered");
  const program = (name, writers) => {
    const directory = path.join(home, "programs", name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, "board.json"), JSON.stringify({ writers }));
    writeFileSync(path.join(directory, "rulings.md"), `# ${name} rulings\n`);
    return directory;
  };
  const owner = program("owner", { writer: { runtime: "claude", worktree } });
  program("other", {});
  const homes = { HOME: root, FLEET_HOME: home };
  const sources = (checkout, chat = {}) => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e",
    `const { settlementSources } = await import(${JSON.stringify(MODULE)}); console.log(JSON.stringify(settlementSources(process.argv[1])));`,
    checkout], { encoding: "utf8", env: outsideChat({ ...homes, ...chat }) }));
  const bind = (chat, name) => bindChat(chat, home, name, homes);
  return { bind, owner, worktree, repo, sources };
}

test("ISS-16226 AC-12 an unbound chat reads the rulings of the one program that registers the worktree", (t) => {
  const { owner, worktree, sources } = fleet(t);
  assert.deepEqual(sources(worktree), ["# owner rulings\n"]);
  rmSync(path.join(owner, "rulings.md"));
  assert.deepEqual(sources(worktree), [null], "a program without rulings has none to offer");
});

test("ISS-16226 AC-13 AC-14 an unregistered worktree or a chat of another program settles nothing", (t) => {
  const { bind, worktree, repo, sources } = fleet(t);
  assert.deepEqual(sources(repo("unregistered")), [null]);
  bind("chat-owner", "owner");
  bind("chat-other", "other");
  assert.deepEqual(sources(worktree, chatEnv("chat-owner")), ["# owner rulings\n"]);
  const conflicting = sources(worktree, chatEnv("chat-other"));
  assert.deepEqual(conflicting, [null]);
  assert.equal(settlementProblems("- Decision: AC-2 is read as covering only the web app.", conflicting).length, 1);
});
