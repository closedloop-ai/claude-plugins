import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { appBinaryGuard } from "./app-binary-guard.mjs";
import { applyHookOverride } from "./hook-override.mjs";

const RULE = {
  app: "Sample", directory: "apps/shell", package: "shell", identity: { file: "builder.yml", text: "productName: Sample" },
  profile: "~/Profiles/Sample", isolation: "--user-data-dir=", isolatedMode: { name: "SAMPLE_FIXTURE_MODE", values: ["1", "true"] },
  launchers: [
    { script: "apps/shell/scripts/launch.mjs", passes: "--", unless: ["--prepare-only"] },
    { script: "tools/drive.ts", when: "^(?=.*\\bup\\b)(?=.*\\bshell\\b)(?=.*--mode[= ]bridge\\b)" },
  ],
  run: "`pnpm drive up shell`",
};
const providers = () => [{ contract: { data: { guards: { appProfile: RULE } } } }];

/** A checkout of the sample app beside an unrelated electron app; no command is ever run. */
function checkout(t) {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "vibe-app-profile-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, "wt");
  const put = (file, text) => {
    mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
    writeFileSync(path.join(home, file), typeof text === "string" ? text : JSON.stringify(text));
  };
  put("wt/package.json", { scripts: { dev: "turbo dev", web: "turbo dev --filter=web", "shell:start": "cd apps/shell && pnpm run start", drive: "node --import tsx/esm tools/drive.ts" } });
  put("wt/justfile", [
    "root := justfile_directory()", "", "shell-build:", "    pnpm -C apps/shell build", "", "shell-dev:", "    cd apps/shell && pnpm run dev", "",
    "shell-fixture:", "    cd apps/shell && \\", "    SAMPLE_FIXTURE_MODE=1 \\", "    pnpm run dev", "", "shell-walk *ARGS:", '    "{{justfile_directory()}}/apps/shell/scripts/walk.sh" {{ARGS}}', "",
    "shell-all: shell-build shell-dev", "", "alias sd := shell-dev", "",
  ].join("\n"));
  put("wt/apps/shell/builder.yml", "appId: x\nproductName: Sample\n");
  put("wt/apps/shell/package.json", { name: "shell", main: "dist/main.js", scripts: {
    start: "node scripts/preflight.mjs && electron .", dev: "node scripts/launch.mjs", "dev:prepare": "node scripts/launch.mjs --prepare-only",
    build: "pnpm run build:main && vite build", "build:main": "vite build --config main.ts", package: "pnpm build && node scripts/run-electron-builder.mjs",
    test: "playwright test", profile: "tsx scripts/profile.ts" } });
  put("wt/apps/web/package.json", { name: "web", scripts: { dev: "next dev", start: "next start" } });
  put("other/package.json", { scripts: { start: "electron ." } });
  mkdirSync(path.join(home, "Applications/Sample.app"), { recursive: true });
  symlinkSync(path.join(root, "apps/shell"), path.join(home, "shell-link"));
  const options = { providers, home, environment: { HOME: home } };
  const event = (command, cwd = root) => ({ hook_event_name: "PreToolUse", tool_name: "Bash", cwd, tool_input: { command } });
  return { home, root, options, event, guard: (command, cwd) => appBinaryGuard(event(command, cwd), options)?.reason ?? null };
}

test("a branch build started on the default profile is refused in every command shape, naming the isolated way", (t) => {
  const { home, root, guard } = checkout(t);
  const shell = path.join(root, "apps/shell");
  const refused = [
    "electron apps/shell", "cd apps/shell && electron .", "cd apps/shell && ./node_modules/.bin/electron dist/main.js", `electron ${shell}`,
    "(cd apps/shell && nohup electron . > /tmp/log 2>&1 &)", "PID=$(cd apps/shell && electron . & echo $!)", 'D=apps/shell; electron "$D"', "bash -lc 'cd apps/shell && electron .'",
    "timeout 30 electron apps/shell",
    "nice -n 5 electron apps/shell", "env -u SAMPLE_FIXTURE_MODE electron apps/shell", "npx cross-env A=1 electron apps/shell", "electron -r ./hook.js apps/shell",
    "cd apps/shell && pnpm exec electron .", "pnpm -C apps/shell exec electron .", "pnpm --filter shell exec electron .", "cd apps/shell && npx electron .", "npx -y electron@43 apps/shell",
    "cd apps/shell && npm exec -- electron .", "cd apps/shell && yarn electron .", "node apps/shell/node_modules/electron/cli.js apps/shell", "bunx electron apps/shell",
    "cd apps/shell && pnpm start", "cd apps/shell && pnpm run start", "pnpm -C apps/shell start", "pnpm --dir=apps/shell run dev", "pnpm --filter shell dev", "pnpm --filter=shell... run start",
    "npm --prefix apps/shell start", "npm -w shell run start", "yarn --cwd apps/shell start", "yarn workspace shell start", "cd apps/shell && bun run start", "pnpm -r start",
    "pnpm shell:start", "pnpm run dev", "turbo run dev --filter=shell", "pnpm exec turbo dev", "turbo run shell#dev", "just shell-dev",
    "node apps/shell/scripts/launch.mjs", "cd apps/shell/src && node ../scripts/launch.mjs --static", "pnpm drive up shell --mode bridge", `cd ${home}/shell-link && electron .`,
    "open apps/shell/dist/mac/Sample.app", "open -n -a apps/shell/dist/mac/Sample.app", "open -na apps/shell/dist/mac/Sample.app/", "open apps/shell/dist/*/*.app", "open tmp/artifact/Sample.app",
    "open -a apps/shell/node_modules/electron/dist/Electron.app --args apps/shell", "SAMPLE_FIXTURE_MODE=1 open apps/shell/dist/mac/Sample.app",
    // The switch does not reach the app, names no folder, or names the default profile itself.
    "electron apps/shell -- --user-data-dir=/tmp/p", "pnpm -C apps/shell start -- --user-data-dir=/tmp/p", "pnpm -C apps/shell dev --user-data-dir=/tmp/p", "npm --prefix apps/shell start --user-data-dir=/tmp/p",
    "npm --prefix apps/shell run dev -- --user-data-dir=/tmp/p", "electron apps/shell --user-data-dir /tmp/p", "electron apps/shell --user-data-dir=", `electron apps/shell --user-data-dir=${home}/Profiles/sample`,
    "open apps/shell/dist/mac/Sample.app --user-data-dir=/tmp/p", "pnpm drive up shell --mode bridge --user-data-dir=/tmp/p", "SAMPLE_FIXTURE_MODE=0 pnpm -C apps/shell start",
    "SAMPLE_FIXTURE_MODE=1; pnpm -C apps/shell start", "pnpm -C apps/shell dev -- -- --user-data-dir=/tmp/p", "node apps/shell/scripts/launch.mjs -- --static -- --user-data-dir=/tmp/p",
    // A binary run without exec, several recipes, options after the script name, globs and any word order.
    "pnpm turbo dev", "pnpm turbo dev --filter=shell", "cd apps/shell && yarn turbo dev", "bun turbo dev --filter shell", "pnpm tsx tools/drive.ts up shell --mode bridge",
    "just shell-build shell-dev", "just shell-all", "just sd", "npm start --prefix apps/shell", "npm run dev -w shell",
    "pnpm --filter './apps/*' dev", "pnpm --filter 'she*' dev", "npx turbo dev --filter='./apps/**'", "pnpm drive up --mode bridge shell", "pnpm drive --mode=bridge up --name x shell",
    "corepack pnpm dev", "mise exec -- pnpm dev", "cd apps/shell && node --run start", 'open -n "$(pwd)/apps/shell/dist/mac/Sample.app"', 'cd apps/shell && electron "$PWD"',
    // turbo passes on only the variables its configuration names.
    "SAMPLE_FIXTURE_MODE=1 pnpm dev", "SAMPLE_FIXTURE_MODE=1 turbo dev --filter=shell",
  ];
  const named = /branch build of Sample on the default profile \(~\/Profiles\/Sample\).*`pnpm drive up shell`/;
  assert.deepEqual(refused.filter((command) => !named.test(guard(command) ?? "")), []);
  assert.match(guard("pnpm -C apps/shell start"), /add --user-data-dir=<a new temporary folder> right after the app's path/);
  assert.match(guard("pnpm -C apps/shell dev"), /end the command with -- --user-data-dir=<a new temporary folder>/);
  assert.match(guard("open apps/shell/dist/mac/Sample.app"), /end the command with --args --user-data-dir=<a new temporary folder>/);
});

test("isolated launches, builds, other apps and the installed app are left alone", (t) => {
  const { home, guard } = checkout(t);
  const allowed = [
    "electron apps/shell --user-data-dir=/tmp/p", 'electron --user-data-dir="$PROFILE" apps/shell', "P=$(mktemp -d); electron apps/shell --user-data-dir=$P", 'electron apps/shell --user-data-dir="$(mktemp -d)"',
    "cd apps/shell && pnpm start --user-data-dir=.profile", "pnpm -C apps/shell dev -- --user-data-dir=/tmp/p", "npm --prefix apps/shell start -- --user-data-dir=/tmp/p", "npm --prefix apps/shell run dev -- -- --user-data-dir=/tmp/p",
    "yarn --cwd apps/shell start --user-data-dir=/tmp/p", "node apps/shell/scripts/launch.mjs --static -- --user-data-dir='/tmp/a b'", "open -n apps/shell/dist/mac/Sample.app --args --user-data-dir=/tmp/p",
    "SAMPLE_FIXTURE_MODE=1 pnpm -C apps/shell dev", "export SAMPLE_FIXTURE_MODE=true && electron apps/shell", "just shell-fixture", "open --env SAMPLE_FIXTURE_MODE=1 apps/shell/dist/mac/Sample.app",
    "pnpm drive up shell", "pnpm drive up shell --mode e2e --user-data-dir /tmp/p", "apps/shell/scripts/walk.sh", "just shell-walk --keep", "pnpm --filter shell profile launch --profile /tmp/p",
    "pnpm -C apps/shell build", "pnpm -C apps/shell package", "pnpm -C apps/shell dev:prepare", "just shell-build", "pnpm -C apps/shell test", "pnpm -C apps/shell install", "just --list", "turbo dev --dry", "just --usage shell-dev", "just shell-walk shell-dev",
    "npm run dev --prefix apps/web", "npm run dev -w web", "pnpm --filter './packages/*' dev", "pnpm --filter 'web*' dev", "turbo dev --filter='./apps/*' --filter='!shell'",
    "SAMPLE_FIXTURE_MODE=1 turbo dev --filter=shell --env-mode=loose", "pnpm turbo dev --filter=web", "pnpm turbo dev --filter=web --filter=api", "pnpm turbo build", "pnpm turbo build --filter=shell", "pnpm turbo typecheck --filter=...shell", "pnpm drive up web --mode bridge",
    "electron --version", "pnpm -C apps/shell exec electron --version", "ELECTRON_RUN_AS_NODE=1 electron apps/shell/scripts/x.js", "pnpm rebuild electron", "electron-builder --dir apps/shell",
    "pnpm web", "pnpm -C apps/web dev", "pnpm --filter web dev", "pnpm --filter '!shell' -r dev", "turbo dev --filter=web --filter=api", "cd apps/web && turbo dev", "cd apps/web && pnpm start",
    `cd ${home}/other && pnpm start`, `electron ${home}/other`, "electron", "npx electron",
    `open ${home}/Applications/Sample.app`, "open -a Sample", "open /Applications/Sample.app", "open -b com.sample.app", "open -R apps/shell/dist/mac/Sample.app", "open -a TextEdit apps/shell/dist/mac/Sample.app",
    "open apps/shell/dist", "open apps/shell/dist/Sample.dmg", "open tools/Other.app", "open https://example.com", "ls apps/shell/dist/mac/Sample.app",
    "echo 'electron apps/shell'", "git commit -m 'pnpm -C apps/shell start'", "rg 'electron .' apps/shell", "cat <<'E'\nelectron apps/shell\nE",
    // Not readable here: an unknown folder, another machine, or a program that starts the app by itself.
    'cd "$WT" && electron .', 'pnpm -C "$DIR" start', "ssh build 'cd wt/apps/shell && electron .'", "./scripts/start-app.sh", "node -e \"require('child_process').spawn('electron', ['apps/shell'])\"",
  ];
  assert.deepEqual(allowed.filter((command) => guard(command) !== null), []);
  assert.equal(guard("cd apps/shell && pnpm start", path.join(home, "missing")), null);
});

test("without the provider's description of its app every launch passes", (t) => {
  const { options, event } = checkout(t);
  for (const none of [() => [], () => [{ contract: { data: {} } }]]) {
    for (const command of ["pnpm -C apps/shell start", "open apps/shell/dist/mac/Sample.app"]) assert.equal(appBinaryGuard(event(command), { ...options, providers: none }), null);
  }
});

test("a person's reply lets the refused launch run", (t) => {
  const { home, options, event } = checkout(t);
  const session = "a3aafe01-1a01-4f2d-afbe-b17682bfd601";
  const transcript = path.join(home, ".claude/projects/-repo", `${session}.jsonl`);
  mkdirSync(path.dirname(transcript), { recursive: true });
  writeFileSync(transcript, "");
  const launch = { ...event("pnpm -C apps/shell start"), session_id: session, transcript_path: transcript, tool_use_id: "toolu_1" };
  const denied = () => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: appBinaryGuard(launch, options).reason } });
  const settings = { home, env: { HOME: home }, runtime: "claude", interactive: false, allowClaudeTool: true };
  const refused = applyHookOverride(launch, denied(), settings);
  const reason = refused.hookSpecificOutput.permissionDecisionReason;
  const code = /Approve vibe override ([0-9a-f]{12})/.exec(reason)?.[1];
  assert.ok(code, reason);
  assert.equal(applyHookOverride(launch, denied(), settings).hookSpecificOutput.permissionDecision, "deny", "no reply yet");
  writeFileSync(transcript, JSON.stringify({ parentUuid: null, isSidechain: false, sessionId: session, type: "user", uuid: "aa3ab401-8d11-444b-bf88-2ac0fb9ac1c0",
    timestamp: new Date(Date.now() + 1000).toISOString(), message: { role: "user", content: [{ type: "text", text: `Approve vibe override ${code}` }] } }) + "\n");
  assert.notEqual(applyHookOverride(launch, denied(), settings)?.hookSpecificOutput?.permissionDecision, "deny");
});
