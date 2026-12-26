#!/bin/bash
  # vibe's cloud environment setup: only what any repository's cloud lanes need. A vibe provider may ship its own
  # script for a repository's extra tools; `cloud-worker.mjs check` prints whichever one this install uses.
  # Provisioning errors are warnings so a mirror outage does not archive the session before a capability probe runs.
  # Validation still verifies the actual tools before admitting a lane that needs them.
  SUDO=""
  if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then
    SUDO=sudo
  fi

  # Package repair: a cached environment can hold packages dpkg left unpacked at a conffile prompt with no input.
  # These are the same lines as PACKAGE_REPAIR in cloud-validation-host.mjs, which cloud validation also runs before
  # any lane: finish any interrupted configuration keeping existing conffiles, and require no package partly installed.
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

  # BEGIN display stack
  # The virtual display and Electron's runtime: Xvfb, xvfb-run and xauth for displayless Desktop E2E lanes
  # (cloud-validation-e2e.mjs) and the capability probe's Electron window, D-Bus for a suite's session bus, and GTK 3,
  # which Electron needs and Chromium's own dependencies do not include.
  apt_install() {
    $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold "$@" </dev/null
  }
  # The npm registry can refuse for a short while (HTTP 429).
  with_retries() {
    for wait in 10 30 0; do
      "$@" </dev/null && return 0
      [ "$wait" = 0 ] || { echo "a download failed; trying again in $wait s" >&2; sleep "$wait"; }
    done
    return 1
  }
  $SUDO apt-get update </dev/null || echo "apt update failed; trying cached package indexes" >&2
  apt_install xvfb xauth dbus || echo "Xvfb, xauth and D-Bus install failed" >&2
  # Ubuntu 24.04 names GTK 3 libgtk-3-0t64; earlier releases name it libgtk-3-0.
  apt_install libgtk-3-0t64 || apt_install libgtk-3-0 || echo "GTK 3 install failed" >&2
  for tool in Xvfb xvfb-run xauth dbus-run-session; do
    command -v "$tool" >/dev/null || echo "$tool is missing after install" >&2
  done
  # Chromium's (and so Electron's) system libraries and fonts, as Playwright installs them for this distribution.
  with_retries $SUDO env PATH="$PATH" npx --yes playwright@1.65.0 install-deps chromium \
    || echo "Chromium system dependencies install failed" >&2
  # END display stack

  # pnpm, which lanes and the capability probe (`pnpm dlx electron`) run. The image's pnpm self-switch can leave an
  # unrunnable placeholder; corepack installs a working one ahead of it on the agent's PATH.
  mkdir -p "$HOME/.local/bin"
  export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
  if corepack enable --install-directory "$HOME/.local/bin" pnpm; then
    rm -rf "$HOME/.local/share/pnpm/.tools"
  else
    echo "corepack failed; keeping the existing pnpm installation" >&2
  fi
  exit 0
