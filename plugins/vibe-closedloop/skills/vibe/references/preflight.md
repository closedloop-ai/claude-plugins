# Preflight fixes

Steps in this file written for symphony-alpha apply only in a repository that commits `.closedloop-ai/vibe-recipes.json`.

The preflight uses the checkout `--repo` names, else the one the command runs
in, else the one remembered in `~/.codex/vibe/config.json`, and remembers the
one it used there. Any git checkout is accepted. `vibe-sessions.mjs` records
the checkout on each session it creates. Paths can contain spaces
(for example a checkout inside a folder named `Active Work`), so quote every
path in every command.

Vibe sessions run on a Vercel environment, not a local web stack, so the
preflight does not check Docker; `gh` matters because workers push the
session's branch and start its environment through GitHub.

Preflight verifies access through `bkt` for HTTPS origins on `bitbucket.org`
and SSH origins on `ssh.bitbucket.org`. Other checkouts use the existing `gh` check. See
[repository hosts and workspaces](code-hosts.md) for setup and the workspace format.

For `bitbucket-cli-setup`, follow the installation, sign-in or context command
printed by preflight. Fix the manifest path, comparison ref or dependency named by
`edit-workspace` before retrying.

`scripts/vibe-preflight.sh` reports each failure with a `fix` key. Apply the
matching fix below, then re-run the script. Run fixes yourself in the terminal.

Keep the selected preflight arguments on every rerun:

- Preserve `--runtime codex` or `--runtime claude` for the active harness and
  any explicit `--codex` CLI path. Codex otherwise uses its PATH executable or
  the ChatGPT app's bundled CLI, as in the installation guide.
- Common/prototype checks keep `--prototype`, while app preflight omits it. A
  prototype does not need the app's public PostHog key.
- Repo choice and cloning replace the `--repo` path but preserve `--prototype`
  when selected.
- Missing Node uses the ordinary `install-node` fix before the core check can
  run.

Never use Computer Use (`guardrails.md`, "Processes and state"): a dialog
that needs a click is the person's, asked in one plain line. Never type,
store, or ask for a password or token; when an installer asks for the Mac
password, tell the person "Your Mac is asking for your password to finish
installing <thing>; type it in the prompt" and wait.

| fix | What to do |
|---|---|
| `<Codex CLI> plugin add closedloop-core@closedloop-ai` | Stop; never run it (`guardrails.md`, "Plugins and tooling"). A human installs closedloop-core as `INSTALL.md` describes; report the blocker as that section says. |
| `<Codex CLI> plugin add vibe-core@closedloop-ai` | Stop; never run it, as for closedloop-core. A human installs vibe-core (vibe's hooks) and approves its hooks as the setup check's hook line says; report the blocker the same way. |
| `unsupported-os` | Stop. This flow supports macOS only. Tell the person and engineering. |
| `install-xcode-clt` | `xcode-select --install`, then ask the person to click Install and Agree in the system installer, and wait for it to finish. |
| `install-homebrew` | `NONINTERACTIVE=1 /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"`. It asks for the Mac password through sudo. Afterwards add brew to the shell: `echo 'eval "$(/opt/homebrew/bin/brew shellenv)"' >> ~/.zprofile && eval "$(/opt/homebrew/bin/brew shellenv)"`. |
| `install-node` | The Node that vibe commands actually run (first on PATH, both here and in a new shell) is missing or outside the checkout's `engines` range; the `detail` names the version, its location, and the range. Follow "Supported Node" below. |
| `install-pnpm`, `install-yarn`, `install-bun`, `install-npm` | The checkout's lockfile names that package manager and it is not installed. pnpm: `corepack enable && corepack prepare pnpm@latest --activate`; yarn: `corepack enable && corepack prepare yarn@latest --activate` (inside the repo its `packageManager` field pins the exact version); bun: `brew install oven-sh/bun/bun`; npm ships with Node (`install-node`). |
| `brew-install-jq` | `brew install jq` |
| `brew-install-gh` | `brew install gh`, then apply `gh-auth-login`. |
| `claude-auth-login` | Claude Code only: the `claude` command that runs this session's workers is signed out. Return `NEEDS_PERSON` with exactly: "Your Claude sign-in on this Mac has run out, so I can't start the helpers that build your change. Open the Terminal app (press Cmd and Space, type Terminal, press Return), type claude auth login and press Return, then finish signing in in the browser window that opens. Tell me when you're done." Never give `claude /login` instead: it opens a full Claude session in the Terminal that prints the project's permission rules and asks about project connections. Re-run the preflight once they say they're done. |
| `claude-protected-hook-version` | Claude Code only: the headless writer requires Claude Code 2.1.295 or newer for a failure-blocking protected-write hook. Check the installed CLI version and that the installed vibe guard is a regular file. Update the standalone Claude CLI through its supported updater when needed, without changing any plugin, then rerun the writer preflight. If the guard is missing, diagnose the installed release internally. Preserve the same request and writer; ask the person nothing. |
| `gh-auth-login` | You run it; the person only finishes the GitHub page in the browser. Follow "Signing in to GitHub" below. Never send the person to the Terminal app for it. |
| `ask-for-repo-path` | No git checkout was named, the command does not run in one and none is remembered (with the bound provider naming its repository: none of those, nor any found under the home folder, is a checkout of it), or the folder given with `--repo` is not a git checkout. Resolve the active workspace or recorded session internally first. If none is found, ask the person in plain words which project folder to work in ("Which folder holds the project you want to change?"), then rerun with `--repo "<their folder>"`; never clone a copy or guess. |
| `choose-repo` | The bound provider names its repository and more than one checkout of it was found under the home folder (the `detail` lists them, separated by a vertical bar). Resolve the active workspace or recorded session through current evidence, then rerun with `--repo "<chosen folder>"`. If it remains ambiguous, return `BLOCKED` internally rather than asking the person a technical checkout question or guessing. |
| `allow-folder-access` | macOS did not let Codex look inside the folders in `detail` while searching for the bound provider's repository. Return `NEEDS_PERSON`: "Your Mac is asking whether Codex can open your <folder> folder; click Allow." If no prompt appears, they allow it in System Settings, Privacy & Security, Files & Folders, under ChatGPT. Then re-run the preflight. Never clone while this is unresolved; the checkout may be in that folder. |
| `provider-broken` | The session's bound provider cannot be read; the `detail` is its reason and names its fix (usually reinstall or update that provider plugin, then start a new chat). Return `BLOCKED` with the detail; never continue on the generic text. |
| `ask-for-repo-path` (the ClosedLoop app) | When the person works on the ClosedLoop app and has no checkout of it yet: `mkdir -p "$HOME/Source" && gh repo clone closedloop-ai/symphony-alpha "$HOME/Source/symphony-alpha"`, run the preflight with `--repo "$HOME/Source/symphony-alpha"` so it is remembered, then apply `run-loops-setup`. |
| `posthog-key-missing` | Neither the checkout's `apps/app/.env.local` nor the production app's page gave the public PostHog key the flag snapshot needs (`detail` says why; usually no network). Check the Mac is online and re-run the preflight. If it still fails, tell the person "I can't reach the product's analytics settings right now; engineering can help." and show `detail` to engineering. Never ask the person for a key or a Vercel sign-in. |
| `run-loops-setup` | In the remembered checkout (`repo` detail; quote the path, it can contain spaces): `git -C "<repo>" pull --ff-only origin main` only if the working tree is clean, then `cd "<repo>" && ./.closedloop-ai/loops-setup.sh`. If it reports missing env values, show the exact names to engineering rather than guessing values. |

## Bootstrap

The bootstrap is what the repository documents for a fresh checkout or
worktree: the setup steps in its `AGENTS.md`, else its README, else an install
from its lockfile (`install-dependencies` above). With a provider that has
recipes for the repository, its bootstrap wins.

## Supported Node

Install `node@24` when the range accepts 24 (a range such as `>=22`
does), otherwise `node`. Then put it first on PATH for every new
shell, including Codex's non-interactive ones. Each profile file gets one
marked block, appended at the end so it comes after Homebrew's own setup; a
file that already has the marker is left alone:

```bash
brew install node@24
NODE_BIN="$(brew --prefix node@24)/bin"
for f in "$HOME/.zshenv" "$HOME/.zprofile"; do
  touch "$f"
  grep -qF '# vibe: supported Node first' "$f" ||
    printf '\n# vibe: supported Node first\nexport PATH="%s:$PATH"\n' "$NODE_BIN" >> "$f"
done
```

Add the same block to `~/.bash_profile` only if that file already exists.
Do not unlink or remove the old Node; other tools may use it. Re-run the
preflight in a new command: the `node` check must pass, which means both this
shell and a new one run a supported version. Then apply the checkout's `install-<package manager>`
fix if it is now missing.

## Beyond the script

These are checked by the skill, not the script:

- ClosedLoop MCP: call `get-me`. If it fails, dispatch `vibe-setup-worker`
  to restore the `closedloop` connection as "Restoring a connection" below
  says. Never send the person into the app's Settings to find it.
- Codex Browser plugin: the in-app Browser must be available. If it is not,
  stop; a human adds it (`guardrails.md`, "Plugins and tooling").
- Codex plugin hooks: the person reviews and trusts the current vibe hook
  definition, by the steps the setup check's hook line names, before relying on its PreToolUse refusals.
  `plugin-version.mjs check` reads current trust from Codex's `hooks/list`.
  An approved status describes the current definition. Re-approving the same
  definition can leave its trusted hash unchanged, so a watcher cannot detect
  the approval action or its timing from the hash.
  Installing the plugin alone does not trust hooks; until a hook has recorded
  the conversation, `plugin-version.mjs loaded` reports `enforced: false` and
  work can continue without recorded load evidence.

## Commands the sandbox blocks

In Codex's default "Ask for approval" mode a command runs in a sandbox that
can write only inside the workspace and has no network. So `codex mcp add`
fails ("failed to persist config ... Operation not permitted"), and
`codex mcp login`, `gh auth login` and installers fail on the network. The
startup `plugin-version.mjs check` reads the latest release from GitHub and
saves its result under `~/.codex/vibe`, so it fails the same way; it is run
escalated from the first try (`SKILL.md`, section 1, "Plugin version"), with
the justification "Check whether vibe is up to date". Never
hand such a command to the person or send them to the Terminal app. Run the
same command again with your shell tool's escalated permissions
(`sandbox_permissions: "require_escalated"`) and a plain `justification`
that says what it is for, such as "Sign in to GitHub". Codex then shows the person "Allow ChatGPT to run this command?"
with your justification, and runs the command outside the sandbox once they
click Allow once. Request escalation only for the commands this file names.

The other vibe scripts that write under `~/.codex/vibe` are named here too:
`vibe-preflight.sh` (the remembered checkout),
`session-questions.mjs` without `--worktree`, `precedent-check.mjs` without
`--out`, `e2e-lock.mjs` and `image-head.mjs record`. Each prints
`"escalate":true` with its own `justification` when the sandbox refused its
write. Run the same command again escalated with that justification before
going on; never treat the first output as the answer, and never read the
refusal as the script's verdict. Setup does not stop on the remembered
checkout: it is found again on the next run.
In "Full access" mode there is no prompt and the command just runs. This
holds for a spawned worker too: its request reaches the person the same way.

Before dispatching `vibe-setup-worker` for a sign-in on Codex, tell the
person in one line: "I'm reconnecting <ClosedLoop|GitHub> for you. If ChatGPT
asks whether it can run a command, click Allow once." If they deny it,
return `BLOCKED` with the command for engineering; never ask again in other
words.

## Restoring a connection

`vibe-setup-worker` runs every command itself. The person only signs in, in
the browser, with their own account, and starts a new chat only when step 5
says so. Never type, paste or ask for a password, code or token, and never
send the person into the app's Settings. The connection is `closedloop` when
`get-me` failed and `closedloop-graph` when `sync_status` failed.

On Codex, `"<codex>"` is the Codex CLI the installation guide uses (`codex`
on PATH, otherwise
`/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`):

1. Run `"<codex>" mcp list` and read the connection's row, its `Status` and
   `Auth` columns.
2. Choose the command:
   - `closedloop` has no row: `"<codex>" mcp add closedloop --url https://mcp.closedloop.ai/mcp`.
     It opens the ClosedLoop sign-in itself; no `mcp login` follows it.
   - The row's `Auth` is `Not logged in`, or the row is `closedloop` with
     `Auth` `OAuth` (its sign-in may have run out): `"<codex>" mcp login <name>`.
   - `closedloop-graph` has no row, or the row's `Status` is `disabled`:
     return `BLOCKED` with the row for engineering. Its connection details
     come from engineering, never from the person.
   - Anything else: no command; return `DONE` saying so, for step 5.
3. Start the command in the background, so the sign-in page stays open while
   the person reads your message, for example
   `nohup "<codex>" mcp login closedloop > "$HOME/.codex/vibe/sign-in.log" 2>&1 &`,
   requesting escalation as "Commands the sandbox blocks" says when the
   sandbox refuses it. It opens a ClosedLoop sign-in page in the browser.
   Return `NEEDS_PERSON` with exactly: "A ClosedLoop sign-in page just opened
   in your browser. Sign in there with your own ClosedLoop account, then tell
   me when you're done."
4. When the person says they are done, `"<codex>" mcp list` must show the
   row with `Auth` `OAuth`; otherwise return `BLOCKED` with the row and the
   log for engineering. Return `DONE` naming the command that ran (`add` or
   `login`).
5. The orchestrator then finds out whether this chat has the connection.
   Checked on 2026-10-28 against the ChatGPT app's own Codex app server with
   a local sign-in server:
   - After `login` or no command: call `get-me` (or `sync_status`) again in
     this chat. A connection that failed when this chat started reconnects at
     the person's next message, so it usually answers now: carry on, with no
     new chat.
   - It still fails, or the command was `add`: this chat keeps the sign-in
     it started with (a sign-in that ran out while it was open stays broken
     here), and a connection added while a chat is open never reaches that
     chat. Send exactly: "You're connected to ClosedLoop. To use the
     connection, click New chat in the sidebar and type $vibe." Quitting the
     app is not needed. If it still fails in that new chat, return `BLOCKED`
     with the row and the error for engineering.

On Claude Code (checked on 2026-10-28 with Claude Code 2.1.308 the same way),
`claude mcp get <name>` run from the home folder shows the connection's
`Status:` line:

- A conversation that started while the connection needed a sign-in lists
  an `authenticate` tool for it (`mcp__<name>__authenticate`). The
  orchestrator calls it and sends the link it returns with exactly: "Open
  this link to sign in to ClosedLoop with your own ClosedLoop account, then
  tell me when you're done: <link>". Once they sign in, the connection works
  in this same conversation; call `get-me` again and carry on.
- Not configured at all, or anything else: return `BLOCKED` with the
  `Status:` line for engineering. `claude mcp login` needs a terminal, so
  no worker can run it, and a connection added while a conversation is open
  reaches it only after a restart. The smallest one is `/exit` and then
  `claude --continue` in the same folder, which keeps the conversation; never
  `/clear`, which drops it. Never send the person into a settings screen.

## Signing in to GitHub

You run every step; the person only finishes the GitHub page in the
browser. Never send them to the Terminal app.

1. Start `gh auth login --hostname github.com --git-protocol https --web` in
   the background, for example
   `nohup gh auth login --hostname github.com --git-protocol https --web > "$HOME/.codex/vibe/gh-sign-in.log" 2>&1 < /dev/null &`,
   requesting escalation as "Commands the sandbox blocks" says when the
   sandbox refuses it. Run without a terminal, it opens no browser: it copies
   a one-time code to the clipboard and its log prints the code and
   `https://github.com/login/device`.
2. Open that page with `open https://github.com/login/device` (escalated the
   same way if refused) and return `NEEDS_PERSON` with exactly: "A GitHub page
   just opened in your browser. Sign in to GitHub there if it asks, enter the
   code <code> (it's already copied), click Authorize, then tell me when you're
   done."
3. When they say they are done, `gh auth status --hostname github.com` must
   pass; otherwise return `BLOCKED` with its output and the log for
   engineering. Then run `gh auth setup-git`. A GitHub sign-in never needs a
   new chat.
