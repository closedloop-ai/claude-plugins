# ClosedLoop cloud environment setup script

The Setup script for the Claude cloud environment that runs ClosedLoop's vibe cloud lanes (symphony-alpha and
claude-plugins). `cloud-worker.mjs check` prints this script when the pinned environment lacks a tool it installs;
paste the whole block below into the environment's **Setup script** at https://claude.ai/code and save.

The script logs individual provisioning failures and exits successfully. Ubuntu mirror errors or partial package setup
can leave a tool missing. Keeping the session alive lets the capability probe report the affected tool and lets
unrelated lanes run. The managed validation host still verifies package integrity and lane prerequisites.

Run `cloud-worker.mjs pin` while the Claude CLI is signed in to the organization owning this environment.
Older account-only pins need to be re-recorded before a new dispatch. Ordinary `check` reports historical
setup evidence and marks the archive state unverified. The signed-in CLI only accepts an exact environment ID
on `--environment` for self-hosted pools. For a hosted environment, `check --probe` reports the unavailable
transport before mutating any routine. Use the Claude Code environment selector to inspect archive state and
start a session in the configured environment. Use the canonical `cloud-capabilities` lane through `validate`
when a standing-routine validation is appropriate.

For an interrupted local poll, repeat `cloud-worker.mjs validate --request <original request>`. When the provider
has ended the attempt and it failed, ran no lanes or produced no publication, the next identical request starts
a fresh session. Confirmed `abandon` has the same effect. Validation retains the earlier receipt and uses a
fresh result branch on each replacement. An active or uncertain attempt is still reconciled by its saved receipt.
Provider permission checks apply to every attempt. The explicit `validate --rerun` form still checks the original
provider-confirmed canceled or unpublished receipt.

For a cloud write, `dispatch` and `poll` replace a failed, abandoned or empty attempt. `followup` continues a
completed session with a result, or sends the original brief and the follow-up message to a fresh session if the
matching attempt failed. Use the returned `resultBranch` when inspecting a replacement's output.

For evidence from a finished validation, pass its original validation request to
`cloud-worker.mjs followup --request <original request> --session-id <session id> --message <question>`.
The receipt supplies the session's account, environment, repository, and commit binding.

Before dispatch, validation reads the pinned tooling commit's declared host protocols. A host without
`HOST_BATCH_PROTOCOL` runs each requested lane in its own session and returns each member's receipt and result
in `attempts`. If a web runner lacks a required protocol, run the canonical `cloud-capabilities` request on the
updated tooling checkout and set `runtimeTool.commit` and `runtimeTool.ref` to the measured revision.

## E2E selection

Use the web command emitted by the repository's test lane report, including its literal selection variables.
For smoke and changed specs, pass
`E2E_SMOKE_TAG='@smoke' E2E_CHANGED_SPECS='e2e/changed.spec.ts' E2E_QUARANTINE_TAG='@quarantine' E2E_QUARANTINE_SIGNAL_PASS=0 e2e/run-containerized.sh`.
Use empty selection values when the lane report emits them. The runner applies its CI smoke union, sharding and
quarantine policy. To replay a spec selection as the CI rerun job does, pass
`e2e/run-containerized.sh -- e2e/changed.spec.ts --grep-invert @quarantine`.
The `pnpm e2e:containerized --` entry point also accepts committed spec paths, projects, grep and shard selections.
Use `E2E_SMOKE_TAG` with the bare runner to include the same suite setup and quarantine behavior as CI.

Desktop accepts the lane report's literal selection variables before `pnpm --dir apps/desktop test:e2e`.
Nightly shard and worker selections come from the committed Desktop workflows. The runner uses the committed
displayless suite wrapper and its setup steps. Append committed Desktop spec paths to run the selected group
in one invocation.

A failing Playwright lane publishes the available JSON report's bounded counts, test names and first errors
alongside its outcome and redacted output tails. Screenshots, traces and other report attachments stay in
the session.

It holds vibe's generic setup (package repair, the virtual display, GTK 3, D-Bus and Chromium's system dependencies;
the block between `BEGIN display stack` and `END display stack` is vibe's template verbatim) and the ClosedLoop
repositories' own needs:

- zsh, configured (claude-plugins' `node-tests` CI lane).
- uv and Python 3.13 (the Python lanes).
- Node 24 and the repository's pinned pnpm as the agent's defaults (`vibe-eval-t0`, symphony-alpha).
- strace, when available, to identify the executable a strict Turbo test child could not start.
- `gnome-keyring` for symphony-alpha's Desktop E2E keyring session.
- `libnotify4` and `libxss1`, Electron libraries the passing symphony-alpha Desktop E2E cloud run installed, and
  `libsecret-1-0`, which symphony-alpha's Desktop E2E job installs with `gnome-keyring`.
- The pinned Chromium headless shell 1254 in `/opt/pw-browsers` (the browser lanes).

## Publishing a validation receipt

The hosted GitHub proxy can authenticate `gh api user` and still deny a commit-status write with HTTP 403 and
`Write access to this GitHub API path is not permitted through this proxy.` That response identifies a proxy
route restriction. GitHub also requires the publisher to have Commit statuses write permission on the repository.
Keep credentials outside the setup script.

For a declared GitHub workflow, include the fetched default-branch commit as `laneSource.base` in each
`cloud-worker.mjs validate` request. After every lane passes, run
`cloud-worker.mjs publish-workflow-receipt --request <publication.json>` from the laptop.
The publication JSON contains `worktree`, the full `commit` SHA, and a `requests` array of absolute
paths to the original validation JSON files. Publication re-reads the completed Claude outcomes, then
uses the local `gh` login to attest to the exact repository, head, tree, base, and full set of lane recipes.
The PR CI gate verifies the receipt digest, status creator, and repository write permission.

Native package and E2E runs use the repository's native receipt producer and its separate authenticated contract.

```bash
#!/bin/bash
  SUDO=""
  if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then
    SUDO=sudo
  fi

  # zsh (CI's node-tests lane). In a cached environment, dpkg stopped at a
  # conffile prompt with no input and left zsh and zsh-common unpacked but not
  # configured, a state `command -v zsh` accepts. The package repair (the
  # same lines as PACKAGE_REPAIR in cloud-validation-host.mjs, which cloud
  # validation also runs before any lane) finishes any interrupted
  # configuration keeping existing conffiles and requires no package partly
  # installed; then zsh and zsh-common must both be configured.
  ZSH_OK="$(printf 'install ok installed\ninstall ok installed')"
  zsh_state() { dpkg-query -W -f='${Status}\n' zsh zsh-common 2>/dev/null; }
  (
  partly() {
    dpkg-query -W -f='${Status} ${binary:Package}\n' \
      | awk 'NF && ($2 != "ok" || ($3 != "installed" && $3 != "config-files" && $3 != "not-installed")) { print $4 ":" $3 }'
  }
  dpkg-query -W >/dev/null || { echo "dpkg-query failed" >&2; exit 1; }
  $SUDO env DEBIAN_FRONTEND=noninteractive dpkg --force-confdef \
    --force-confold --configure -a </dev/null \
    || { echo "dpkg --configure -a failed" >&2; exit 1; }
  [ -z "$(partly)" ] \
    || { echo "dpkg left packages partly installed: $(partly | tr '\n' ' ')" >&2; exit 1; }
  ) || echo "package repair incomplete; validation will check the tools it needs" >&2
  if [ "$(zsh_state)" != "$ZSH_OK" ]; then
    $SUDO apt-get update </dev/null || echo "apt update failed; trying cached package indexes" >&2
    $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y \
      -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold \
      zsh </dev/null || echo "zsh install failed" >&2
  fi
  [ "$(zsh_state)" = "$ZSH_OK" ] \
    || echo "zsh is not configured: $(zsh_state | tr '\n' ' ')" >&2

  # uv + Python 3.13 (Python lanes)
  if ! command -v uv >/dev/null 2>&1; then
    curl -LsSf https://astral.sh/uv/install.sh | sh || echo "uv failed"
  fi
  export PATH="$HOME/.local/bin:$PATH"
  uv python install 3.13 || echo "python 3.13 failed"

  # Node 24 beside the default Node 22 (vibe-eval-t0 lane)
  N24="$HOME/.node24"
  BASE="https://nodejs.org/dist/latest-v24.x"
  if [ ! -x "$N24/bin/node" ]; then
    A=$(uname -m)
    [ "$A" = "x86_64" ] && A=x64
    [ "$A" = "aarch64" ] && A=arm64
    F=$(curl -fsSL "$BASE/SHASUMS256.txt" \
      | grep -o "node-v24[^ ]*-linux-$A.tar.xz" | head -1)
    if [ -n "$F" ]; then
      mkdir -p "$N24"
      curl -fsSL "$BASE/$F" -o /tmp/n24.tar.xz || echo "n24 dl failed"
      tar -xJf /tmp/n24.tar.xz -C "$N24" --strip-components=1 \
        || echo "n24 unpack failed"
    fi
  fi

  # Node 24 and the repo's pinned pnpm as the agent's defaults.
  # The agent's shell never reads .bashrc; its PATH has ~/.local/bin ahead of /opt/node22/bin.
  mkdir -p "$HOME/.local/bin"
  if [ -x "$HOME/.node24/bin/node" ]; then
    for b in node npm npx corepack; do
      [ ! -x "$HOME/.node24/bin/$b" ] || ln -sf "$HOME/.node24/bin/$b" "$HOME/.local/bin/$b"
    done
  else
    echo "Node 24 is unavailable; keeping the image's Node installation" >&2
  fi
  # The image's pnpm self-switch leaves pnpm 12 as an unrunnable placeholder that
  # turbo can't start ("Exec format error"); corepack installs a working one.
  export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
  if corepack enable --install-directory "$HOME/.local/bin" pnpm; then
    rm -rf "$HOME/.local/share/pnpm/.tools"
  else
    echo "corepack failed; keeping the existing pnpm installation" >&2
  fi

  # BEGIN display stack
  # The virtual display and Electron's runtime: Xvfb, xvfb-run and xauth for displayless Desktop E2E lanes
  # (cloud-validation-e2e.mjs) and the capability probe's Electron window, D-Bus for a suite's session bus, and GTK 3,
  # which Electron needs and Chromium's own dependencies do not include. Without them a fresh environment measured
  # display, electronVersion and electronWindow NO.
  apt_install() {
    $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold "$@" </dev/null
  }
  $SUDO apt-get update </dev/null || echo "apt update failed; trying cached package indexes" >&2
  apt_install xvfb xauth dbus || echo "Xvfb, xauth and D-Bus install failed" >&2
  # Ubuntu 24.04 names GTK 3 libgtk-3-0t64; earlier releases name it libgtk-3-0.
  apt_install libgtk-3-0t64 || apt_install libgtk-3-0 || echo "GTK 3 install failed" >&2
  for tool in Xvfb xvfb-run xauth dbus-run-session; do
    command -v "$tool" >/dev/null || echo "$tool is missing after install" >&2
  done
  # Chromium's (and so Electron's) system libraries and fonts, as Playwright installs them for this distribution.
  $SUDO env PATH="$PATH" npx --yes playwright@1.65.0 install-deps chromium </dev/null \
    || echo "Chromium system dependencies install failed" >&2
  # END display stack

  # symphony-alpha's Desktop E2E job runs its suite inside `dbus-run-session` with an unlocked
  # `gnome-keyring-daemon`, so specs that use safe storage behave as in CI.
  apt_install gnome-keyring || echo "gnome-keyring install failed" >&2
  command -v gnome-keyring-daemon >/dev/null || echo "gnome-keyring-daemon is missing after install" >&2
  # Electron's notification and screen-saver libraries, which the only passing symphony-alpha Desktop E2E cloud run
  # installed beside Xvfb and xauth, and libsecret, which symphony-alpha's Desktop E2E job installs with gnome-keyring.
  apt_install libnotify4 libxss1 libsecret-1-0 || echo "libnotify4, libxss1 and libsecret-1-0 install failed" >&2

  # Install the shared browser required by the pinned browser lanes.
  $SUDO mkdir -p /opt/pw-browsers
  $SUDO env PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers PATH="$PATH" pnpm --package=playwright@1.65.0 dlx playwright install chromium \
    || echo "Chromium install failed" >&2
  test -x /opt/pw-browsers/chromium_headless_shell-1254/chrome-headless-shell-linux64/chrome-headless-shell \
    || echo "pinned Chromium headless shell is missing after install" >&2
  command -v strace >/dev/null 2>&1 || apt_install strace || echo "strace install failed; executable tracing unavailable" >&2
  exit 0
```
