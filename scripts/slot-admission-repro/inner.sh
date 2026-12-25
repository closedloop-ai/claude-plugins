#!/bin/bash
# Inside the container: the CI job's tools, a clone owned by an ordinary user, then the pairs alone and under load.
set -u
out=/out
export DEBIAN_FRONTEND=noninteractive
{ apt-get -o Acquire::Retries=3 update -qq && apt-get -o Acquire::Retries=3 install -y -qq procps git zsh ca-certificates curl; } >"$out/apt.log" 2>&1 || { echo "apt failed"; exit 3; }
install -m 755 /out/node /usr/local/bin/node || exit 4
useradd --create-home --shell /bin/bash runner
as() { runuser -u runner -- env HOME=/home/runner USER=runner PATH="$PATH" "$@"; }
git config --global --add safe.directory '*'
git clone -q --no-hardlinks file:///src /home/runner/work >"$out/clone.log" 2>&1 || { echo "clone failed"; exit 5; }
git -C /home/runner/work remote set-url origin https://github.com/closedloop-ai/claude-plugins.git
chown -R runner:runner /home/runner/work
cd /home/runner/work || exit 6
as bash scripts/slot-admission-repro/versions.sh >"$out/versions-container.txt" 2>&1
r=scripts/slot-admission-repro
{ as bash $r/mkdir-race.sh "$(command -v mkdir)" 1000; gnu=$(command -v gnumkdir) && as bash $r/mkdir-race.sh "$gnu" 1000; } >"$out/mkdir.txt" 2>&1
as node $r/run.mjs --check 0 --lane "$ALONE" --at-once 6 --seconds "$SECONDS_ALONE" --out "$out/alone.json" >"$out/alone.txt" 2>&1
echo "alone exit $?" >>"$out/alone.txt"
scripts=plugins/vibe/skills
for file in $scripts/fleet-orchestrator/scripts/slot-lock.test.mjs $scripts/fleet-orchestrator/scripts/fleet.test.mjs $scripts/vibe/scripts/pre-pr-lanes.test.mjs; do
  as bash $r/load.sh "$file" "$out/load-$(basename "$file" .test.mjs).txt" &
done
sleep 5
as node $r/run.mjs --check 0 --lane "$LOADED" --at-once 4 --seconds "$SECONDS_LOADED" --out "$out/loaded.json" >"$out/loaded.txt" 2>&1
echo "loaded exit $?; load average $(cut -d' ' -f1-3 /proc/loadavg)" >>"$out/loaded.txt"
