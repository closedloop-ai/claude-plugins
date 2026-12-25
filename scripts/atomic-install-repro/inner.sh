#!/bin/bash
# Inside the container: the CI job's tools and a clone owned by an ordinary user, then the repeats with a stopped clock,
# alone, and beside the other test files of the CI shard.
set -u
out=/out variant=$1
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
{ mkdir --version | head -1; mv --version | head -1; ps --version; node --version; as id -u; } >"$out/versions.txt" 2>&1
r=scripts/atomic-install-repro
folder=plugins/vibe/skills/fleet-orchestrator/scripts
target=$folder/fleet-atomic-install.test.mjs
[ "$variant" = main ] || folder=$r/fixed
as node $r/repeat.mjs $folder 20 --seconds 150 --same-second --out "$out/stopped.json" >"$out/stopped.txt" 2>&1
as node $r/repeat.mjs $folder 1000 --seconds "$SECONDS_EACH" --out "$out/alone.json" >"$out/alone.txt" 2>&1
git ls-files -- ':(glob)plugins/**/*.test.mjs' ':(glob)plugins/**/*.test.cjs' ':(glob)plugins/**/*.test.js' |
  awk '(NR - 1) % 3 == 2' >"$out/shard.txt"
grep -qx "$target" "$out/shard.txt" && echo "in the shard" >>"$out/versions.txt"
mapfile -t files < <(grep -vx "$target" "$out/shard.txt")
(while :; do as node --test --test-reporter=dot "${files[@]}" >/dev/null 2>&1; echo "shard run ended" >>"$out/load.txt"; done) &
sleep 5
as node $r/repeat.mjs $folder 1000 --seconds "$SECONDS_EACH" --out "$out/loaded.json" >"$out/loaded.txt" 2>&1
echo "load average $(cut -d' ' -f1-3 /proc/loadavg), ${#files[@]} files" >>"$out/load.txt"
