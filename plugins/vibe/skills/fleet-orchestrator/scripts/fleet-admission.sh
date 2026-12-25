#!/usr/bin/env bash
# One coordinator-side admission spans local and remote heavy queues. It refuses duplicate owner/tree/lane work and
# permits only one declared full-corpus pass for the fleet program.
set -euo pipefail
[ "$#" -ge 6 ] || { echo "usage: fleet-admission.sh <orch> <owner> <source-tree> <ordinary|full-corpus> <lane-key> <launcher...>" >&2; exit 2; }
orch=$1 owner=$2 tree=$3 kind=$4 lane_key=$5
shift 5
[ "$kind" = ordinary ] || [ "$kind" = full-corpus ] || exit 2
root=$orch/.fleet-admission
mkdir -p "$root"
key=$(printf '%s\0' "$owner" "$tree" "$lane_key" | shasum -a 256 | awk '{print $1}')
locks=("$root/work-$key.lock")
[ "$kind" = full-corpus ] && locks+=("$root/full-corpus.lock")
held=()
cleanup() { for lock in ${held[@]+"${held[@]}"}; do rm -rf "$lock"; done; }
child=
stop_child() {
  local fallback=$1 status
  [ -n "$child" ] || exit "$fallback"
  kill -TERM "$child" 2>/dev/null || true
  set +e
  wait "$child"
  status=$?
  set -e
  exit "$status"
}
trap cleanup EXIT
trap 'stop_child 129' HUP
trap 'stop_child 130' INT
trap 'stop_child 143' TERM
for lock in "${locks[@]}"; do
  # A pid file is empty until its owner writes it, so only a recorded pid can prove that owner dead.
  holder=
  IFS= read -r holder 2>/dev/null <"$lock/pid" || true
  if [[ "$holder" =~ ^[1-9][0-9]*$ ]] && ! kill -0 "$holder" 2>/dev/null; then rm -rf "$lock"; fi
  # Rust coreutils' mkdir can exit 0 for a directory another process just created; -v prints only for a created one.
  if [ -z "$(mkdir -v "$lock" 2>/dev/null)" ]; then
    case "$lock" in
      */full-corpus.lock) echo "fleet admission: another full-corpus pass is queued or running" >&2 ;;
      *) echo "fleet admission: duplicate heavy work for owner $owner, source tree $tree and lane $lane_key" >&2 ;;
    esac
    exit 75
  fi
  printf '%s\n' "$$" >"$lock/pid"
  printf '%s\n' "$owner" >"$lock/owner"
  printf '%s\n' "$tree" >"$lock/tree"
  held+=("$lock")
done
"$@" <&0 &
child=$!
set +e
wait "$child"
status=$?
set -e
child=
exit "$status"
