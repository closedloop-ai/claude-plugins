#!/bin/zsh
# Usage: e2e-slot.sh [--head <sha>] [--native-desktop] <owner-label> <command...>
# Native Desktop E2E callers must use --native-desktop; generic web and containerized callers omit it.
# Serializes e2e (shared compose project cl-e2e and fixed ports) on this machine.
# First come, first served: each waiter takes a ticket and runs only when its ticket is the oldest live one.
# The worktree must stay clean and at the HEAD captured when the run entered the queue.
# --head names the pushed commit to test: a rerun started before the push landed once tested the old HEAD
# twice, so with --head the run refuses unless HEAD is that commit, at entry and after waiting.
L=/tmp/cl-e2e.lock
Q=/tmp/cl-e2e.queue
last_owner="$L.last-owner"
zmodload zsh/system || exit 1 # flock, which the kernel releases when its process dies

requested_head=
if [ "$1" = --head ]; then
  requested_head=$2
  shift 2 2>/dev/null || { echo "e2e-slot: --head needs a commit SHA" >&2; exit 2; }
  case $requested_head in
    *[!0-9a-fA-F]*|'') echo "e2e-slot: --head needs a commit SHA, not '$requested_head'" >&2; exit 2 ;;
  esac
fi
native_desktop=false
if [ "$1" = --native-desktop ]; then
  native_desktop=true
  shift
fi
if [ $# -lt 2 ]; then
  echo "Usage: e2e-slot.sh [--head <sha>] [--native-desktop] <owner-label> <command...>" >&2
  exit 2
fi
# A caller that names this wrapper through a variable escapes the static hook check, so the head is required here too.
if [ -z "$requested_head" ]; then
  echo "e2e-slot: --head <sha> is required: name the committed HEAD to test before the owner label" >&2
  exit 2
fi

# One line when this machine's copy is not the newest release installed here. The run goes on either way.
self=${0:A}
releases=()
for file in ~/.claude/plugins/cache/closedloop-ai/vibe/*/skills/fleet-orchestrator/scripts/e2e-slot.sh(N) \
  ~/.codex/plugins/cache/closedloop-ai/vibe/*/skills/fleet-orchestrator/scripts/e2e-slot.sh(N); do
  releases+=("${${file%/skills/*}:t} $file")
done
releases=("${(on)releases[@]}")
released=${releases[-1]#* }
if [ -n "$released" ] && ! cmp -s "$self" "$released"; then
  echo "e2e-slot: this copy differs from the released one; update it: install -m 755 ${(q)released} ${(q)self}.new && mv -f ${(q)self}.new ${(q)self}" >&2
fi

owner=$1; shift
worktree=$(git rev-parse --show-toplevel 2>/dev/null) || {
  echo "e2e-slot: run from the worktree whose commit will be tested" >&2
  exit 1
}
intended_head=${requested_head:-$(git -C "$worktree" rev-parse HEAD)} || exit 1
# The commit under test must be checked out with no modified tracked file. Uses git only: importing this
# from a plugin clone broke every e2e run when that clone was pulled and the file had moved (2026-12-01).
check_tested_head() {
  local head dirty intended=${(L)intended_head}
  if [ ${#intended} -lt 7 ] || [ ${#intended} -gt 40 ]; then
    echo "e2e-slot: name the commit to test as a SHA (--head <sha>)" >&2
    return 1
  fi
  head=$(git -C "$worktree" rev-parse HEAD) || return 1
  if [ "${head[1,${#intended}]}" != "$intended" ]; then
    echo "HEAD-MISMATCH the worktree is at ${head[1,12]}, not $intended_head: check out the commit to test (a failed checkout leaves the old one)" >&2
    return 1
  fi
  dirty=$(git -C "$worktree" status --porcelain --untracked-files=no) || return 1
  if [ -n "$dirty" ]; then
    echo "DIRTY-WORKTREE modified tracked files would make the run test something other than ${head[1,12]}:" >&2
    echo "$dirty" >&2
    return 1
  fi
}

# Check published host ports, not container-only ports. The tab-separated Docker
# fields preserve containers without a Compose label and cover IPv4 and IPv6.
published_port_holders() {
  local containers db_port=${E2E_POSTGRES_HOST_PORT:-55432}
  case $db_port in *[!0-9]*|'') echo "e2e-slot: invalid E2E_POSTGRES_HOST_PORT: $db_port" >&2; return 1 ;; esac
  containers=$(docker ps --format '{{.Names}}\t{{.Label "com.docker.compose.project"}}\t{{.Ports}}') || return 1
  printf '%s\n' "$containers" | awk -F '\t' -v db="$db_port" '
    BEGIN { ports[3000] = 1; ports[3002] = 1; ports[db + 0] = 1 }
    {
      count = split($3, bindings, ", ")
      for (port in ports) {
        for (i = 1; i <= count; i++) {
          if (bindings[i] !~ /:[0-9]+(-[0-9]+)?->/) continue
          split(bindings[i], mapping, "->")
          sub(/^.*:/, "", mapping[1])
          ends = split(mapping[1], range, "-")
          if (port >= range[1] + 0 && port <= range[ends] + 0) {
            printf "port %s held by container %s%s\n", port, $1, ($2 == "" ? "" : " (compose project " $2 ")")
            break
          }
        }
      }
    }
  '
}

# Take a directory that only one process may create. The mkdir of Rust coreutils 0.10 (Ubuntu 26.04) can exit 0 for a
# directory that another process created at the same moment, so the line that -v prints for a created one decides.
create_once() { [ -n "$(mkdir -v "$1" 2>/dev/null)" ]; }

# Takes the lock, or returns 1 to wait. One run at a time judges, clears and takes it, and records its process ID
# before the next run looks, so two waiters never take one cleared lock. A lock with no process ID may belong to a
# run that is about to write it: it is cleared only when it still has none two polls (60 seconds) later.
ownerless_lock= ownerless_polls=0
take_slot() {
  local guard pid lock lease
  : >> "$L.guard"
  zsystem flock -t 5 -f guard "$L.guard" || return 1
  {
    if ! create_once $L; then
      pid=$(cat $L/pid 2>/dev/null)
      if [ -n "$pid" ]; then
        kill -0 $pid 2>/dev/null && return 1
      else
        # Vibe's own e2e lock takes the same directory and names its process only in this file.
        lease=$(sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p' $L/vibe-lease.json 2>/dev/null)
        [ -n "$lease" ] && kill -0 $lease 2>/dev/null && return 1
        lock=$(ls -di $L 2>/dev/null) || return 1
        if [ "$lock" != "$ownerless_lock" ]; then ownerless_lock=$lock ownerless_polls=0; return 1; fi
        (( ++ownerless_polls >= 2 )) || return 1
      fi
      rm -rf $L
      create_once $L || return 1
    fi
    echo $$ > $L/pid; echo "$owner since $(date '+%H:%M')" > $L/owner
  } always { zsystem flock -u $guard }
}

# Refuse a dirty worktree before it occupies the queue. Recheck after waiting so
# a checkout or edit made while queued cannot run under the captured SHA.
check_tested_head || exit 1
mkdir -p $Q
ticket="$Q/$(date +%s%N 2>/dev/null || date +%s)-$$"
echo "$owner" > "$ticket"
trap 'rm -f "$ticket"' EXIT; trap 'rm -f "$ticket"; exit 143' INT TERM
while true; do
  for t in $Q/*(N); do
    p=${t##*-}
    kill -0 $p 2>/dev/null || rm -f "$t"
  done
  head=$(ls $Q | sort | head -1)
  if [ "$Q/$head" = "$ticket" ]; then
    if take_slot; then break; fi
  fi
  holder=$(cat $L/owner 2>/dev/null)
  echo "e2e slot busy: ${holder:-no holder recorded yet}; queue position $(ls $Q | sort | grep -n "${ticket##*/}" | cut -d: -f1); waiting"
  sleep 30 & wait $!
done
rm -f "$ticket"
trap 'rm -rf $L' EXIT; trap 'exit 143' INT TERM
check_tested_head || exit 1
holders=$(published_port_holders) || { echo 'e2e-slot: could not check Docker published ports' >&2; exit 1; }
if [ -n "$holders" ]; then
  if [ -f "$last_owner" ] && [ ! -L "$last_owner" ]; then
    printf 'e2e-slot: previous owner %s\n' "$(head -1 "$last_owner")" >&2
  fi
  printf 'e2e-slot: %s\n' "$holders" >&2
  exit 1
fi
rm -f "$last_owner"
if $native_desktop; then
  unset CLOSEDLOOP_API_KEY
fi
keep_up=false
for arg in "$@"; do
  if [ "$arg" = --keep-up ]; then keep_up=true; break; fi
done
if $keep_up; then
  printf '%s requested --keep-up at %s\n' "$owner" "$(date '+%H:%M')" >> "$L/owner"
  tail -1 "$L/owner" > "$L/kept-owner" && mv -f "$L/kept-owner" "$last_owner" || exit 1
fi
echo "e2e-slot: testing $(git -C "$worktree" rev-parse HEAD)"
"$@"
result=$?
if $keep_up; then
  if tail -1 "$L/owner" > "$L/kept-owner" && published_port_holders >> "$L/kept-owner"; then
    mv -f "$L/kept-owner" "$last_owner"
  fi
fi
exit $result
