#!/usr/bin/env bash
# Usage: slot-lock.sh [--slots N] [--exclusive] [--wait-seconds N] [--preflight-node <file>] [--stack-head <sha>] [--admission-note <text>] <lockName> <ownerLabel> <command...>
#        slot-lock.sh --status [lockName] | --waiters <lockName> <program> [hostCount] | --queue heavy | --prioritize heavy <pid> <reason>
# Runs <command> once one of N slots named <lockName> is free (heavy uses the host count, medium defaults to two), and frees the
# slot when the command exits or this script is interrupted. A slot whose holder pid is dead is reclaimed.
# --exclusive drains and fences both tiers before starting a capture or another timing run.
# Locks live in absolute SLOT_LOCK_DIR (default ~/.local/state/fleet-orchestrator/locks); SLOT_LOCK_POLL_SECONDS
# sets the wait between tries (default 20); SLOT_LOCK_STACK_WAIT_SECONDS bounds the queue behind the e2e stack (default 3600).
set -u

usage() {
  sed -n '2,3p' "$0" | sed 's/^# //' >&2
  exit 2
}

# A positional prompt makes Codex wait for extra input until EOF. Preserve an explicit stdin prompt,
# and preserve stdin when the command is a different tool or uses a switch we cannot resolve.
codex_prompt_argument() {
  [[ ${1##*/} == codex ]] || return 1
  local here
  here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P) || return 1
  node "$here/../../../lib/fleet-orchestrator/scripts/codex-argv.mjs" "$@"
}

# The fleet's exact-head shell calls this after validating the checkout and before running the payload.
if [ "${1:-}" = --run-payload ]; then
  shift
  [ "$#" -gt 0 ] || usage
  if codex_prompt_argument "$@"; then exec "$@" </dev/null; fi
  exec "$@"
fi

lock_root=${SLOT_LOCK_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/fleet-orchestrator/locks}
poll=${SLOT_LOCK_POLL_SECONDS:-20}
slots=
wait_seconds=
draining=
preflight_node=
stack_node=
stack_ticket=
stack_head=
admission_note=
queue_scope=
exclusive=

holders() {
  cat "$lock_root/$1"-*.lock/owner 2>/dev/null | paste -sd ';' -
}

# Read the start time only. Never inspect the command line or environment of a waiter.
start_of() {
  LC_ALL=C ps -o lstart= -p "$1" 2>/dev/null | sed 's/^ *//;s/ *$//'
}

# Match Linux holders by /proc field 22. Legacy and macOS records keep their exact ps format.
slot_start_of() {
  local stat
  local -a fields
  case "${2:-}" in
    linux-ticks:*) ;;
    '') [[ "$OSTYPE" == linux* ]] || { start_of "$1"; return; } ;;
    *) start_of "$1"; return ;;
  esac
  stat=$(<"/proc/$1/stat") || return 1
  # The parenthesized command can contain spaces or closing parentheses.
  [[ "$stat" == *') '* ]] || return 1
  IFS=' ' read -ra fields <<< "${stat##*) }"
  [[ "${fields[19]:-}" =~ ^[0-9]+$ ]] || return 1
  printf 'linux-ticks:%s\n' "${fields[19]}"
}

# A matching label alone is insufficient: only descendants can share the live holder's slot.
ancestor_holds_slot() {
  local candidate holder birth label ancestors parent current=$$ depth=0
  ancestors=' '
  for candidate in "$lock_root"/heavy-[0-9]*.lock; do
    [ -f "$candidate/pid" ] && [ -f "$candidate/process-start" ] && [ -f "$candidate/owner" ] || continue
    IFS= read -r holder <"$candidate/pid" || continue
    IFS= read -r birth <"$candidate/process-start" || continue
    IFS= read -r label <"$candidate/owner" || continue
    [[ "$holder" =~ ^[1-9][0-9]*$ && "$label" == "$owner pid $holder since "* ]] || continue
    [ -n "$birth" ] && [ "$birth" = "$(slot_start_of "$holder" "$birth")" ] || continue
    ancestors+="$holder "
  done
  [ "$ancestors" != ' ' ] || return 1
  while [ "$current" -gt 1 ] && [ "$depth" -lt 64 ]; do
    parent=$(LC_ALL=C ps -o ppid= -p "$current" 2>/dev/null) || return 1
    parent=${parent//[[:space:]]/}
    [[ "$parent" =~ ^[0-9]+$ ]] || return 1
    [[ "$ancestors" == *" $parent "* ]] && return 0
    current=$parent
    depth=$((depth + 1))
  done
  return 1
}

# Read the host's existing fleet configuration without sourcing it.
host_heavy_slots() {
  local config="${FLEET_HOME:-$HOME/fleet-orchestrator}/config.env" count=
  if [ -r "$config" ]; then
    count=$(sed -nE "s/^[[:space:]]*(export[[:space:]]+)?HEAVY_SLOTS=[[:space:]]*['\"]?([1-9][0-9]*)['\"]?([[:space:]]*(#.*)?)$/\2/p" "$config" | tail -n 1)
  fi
  count=${count:-${HEAVY_SLOTS:-}}
  [[ "$count" =~ ^[1-9][0-9]*$ ]] || return 1
  printf '%s\n' "$count"
}

# When no host count is set, an existing holder or release record still identifies a host slot.
observed_heavy_slots() {
  local file count=1
  for file in "$lock_root"/heavy-*.lock "$lock_root"/heavy-*.free; do
    if [[ ${file##*/} =~ ^heavy-([1-9][0-9]*)\.(lock|free)$ && ${BASH_REMATCH[1]} -gt "$count" ]]; then
      count=${BASH_REMATCH[1]}
    fi
  done
  printf '%s\n' "$count"
}

# All queue readers validate the recorded process identity using its start time.
read_waiter() {
  [ -f "$1" ] || return 1
  IFS=$'\t' read -r pid count started scope since cadence label <"$1" || return 1
  [[ "$pid" =~ ^[1-9][0-9]*$ && "$count" =~ ^[1-9][0-9]*$ && -n "$started" ]] || return 1
  [[ "$since" =~ ^[1-9][0-9]*$ && "$cadence" =~ ^[1-9][0-9]*$ ]] || return 1
  [ "$started" = "$(slot_start_of "$pid" "$started")" ]
}

queue() {
  local record pid count started scope since cadence label reason now
  now=$(date +%s)
  for record in "$lock_root"/heavy-*.wait/queue; do
    read_waiter "$record" || continue
    reason=
    if [ -f "${record%/queue}/critical" ]; then IFS= read -r reason <"${record%/queue}/critical"; fi
    printf '%s\t%s\t%s\t%s\t%s\n' "$pid" "$scope" "$label" "$((now - since))" "$reason"
  done
}

# Publish a complete reason against a live wait record. The waiter removes it on exit.
prioritize() {
  local record pid count started scope since cadence label mark pending
  [[ "$1" =~ ^[1-9][0-9]*$ && -n "$2" && "$2" != *$'\n'* && "$2" != *$'\t'* ]] || usage
  for record in "$lock_root"/heavy-"$1"-*.wait/queue; do
    read_waiter "$record" && [ "$pid" = "$1" ] || continue
    mark="${record%/queue}/critical"
    pending=$(mktemp "$lock_root/.critical.XXXXXX") || return 1
    if printf '%s\n' "$2" >"$pending" && ln "$pending" "$mark" 2>/dev/null; then
      rm -f "$pending"
      return 0
    fi
    rm -f "$pending"
  done
  echo "slot-lock: no live unmarked heavy waiter with pid $1" >&2
  return 1
}

# Check the whole host while preserving program scope and the release grace period.
waiters() {
  local record pid count started scope since cadence label n free released available now host_count requested
  now=$(date +%s)
  host_count=${3:-$(host_heavy_slots || observed_heavy_slots)}
  if [ "$1" = heavy ] && [ -d "$lock_root/heavy-capture.fence" ]; then return 0; fi
  for record in "$lock_root/$1"-*.wait/queue; do
    read_waiter "$record" || continue
    [ "$scope" = "$2" ] || continue
    requested=$count
    if [ "$1" = heavy ] && [ "$count" -lt "$host_count" ]; then count=$host_count; fi
    free=0
    for n in $(seq 1 "$count"); do
      [ ! -e "$lock_root/$1-$n.lock" ] || continue
      available=$since
      if [ -f "$lock_root/$1-$n.free" ]; then
        IFS= read -r released <"$lock_root/$1-$n.free" || continue
        if [[ "$released" =~ ^[1-9][0-9]*$ ]] && [ "$released" -gt "$available" ]; then available=$released; fi
      fi
      # The grace period applies to slots the waiter could take at its next poll.
      if [ "$n" -gt "$requested" ] || [ $((now - available)) -gt "$cadence" ]; then free=$((free + 1)); fi
    done
    [ "$free" -gt 0 ] && [ -f "$record" ] && printf '%s\t%s\n' "$label" "$free"
  done
  return 0
}

# Yield to a live critical waiter only for slots within its requested capacity.
critical_precedes() {
  local mark pid count started scope since cadence label
  if [ -n "$wait_dir" ] && [ -f "$wait_dir/critical" ]; then return 1; fi
  for mark in "$lock_root"/heavy-*.wait/critical; do
    [ -f "$mark" ] && read_waiter "${mark%/critical}/queue" && [ "$1" -le "$count" ] && return 0
  done
  return 1
}

# This observation uses the same cap and admission fences as a regular heavy lane.
# It never creates a lock or treats incomplete holder metadata as a free slot.
if [ "${1:-}" = "--capacity" ]; then
  shift
  [ "$#" -le 1 ] || usage
  slots=${1:-$(host_heavy_slots || observed_heavy_slots)}
  [[ "$slots" =~ ^[1-9][0-9]*$ ]] || usage
  wait_dir=
  capacity() {
    local n candidate pid born actual free=0 unknown=0
    if [ -e "$lock_root" ] && { [ ! -r "$lock_root" ] || [ ! -x "$lock_root" ]; }; then
      echo unknown; return
    fi
    if [ -d "$lock_root/heavy-capture.fence" ]; then
      if [ -s "$lock_root/heavy-capture.fence/pid" ]; then echo unavailable; else echo unknown; fi
      return
    fi
    for n in $(seq 1 "$slots"); do
      critical_precedes "$n" && continue
      candidate="$lock_root/heavy-$n.lock"
      if [ ! -e "$candidate" ]; then free=1; continue; fi
      if ! IFS= read -r pid <"$candidate/pid" || ! IFS= read -r born <"$candidate/process-start" ||
         ! [[ "$pid" =~ ^[1-9][0-9]*$ ]] || [ -z "$born" ]; then
        unknown=1; continue
      fi
      actual=$(slot_start_of "$pid" "$born")
      if [ -z "$actual" ] || [ "$actual" != "$born" ]; then unknown=1; fi
    done
    if [ -d "$lock_root/heavy-capture.fence" ]; then echo unknown
    elif [ "$free" = 1 ]; then echo available
    elif [ "$unknown" = 1 ]; then echo unknown
    else echo unavailable; fi
  }
  capacity
  exit
fi

if [ "${1:-}" = "--status" ]; then
  case $# in
    1) printf 'heavy: %s\nmedium: %s\n' "$(holders heavy)" "$(holders medium)" ;;
    2) printf '%s\n' "$(holders "$2")" ;;
    *) usage ;;
  esac
  exit 0
fi
if [ "${1:-}" = "--waiters" ]; then
  [[ $# -ge 3 && $# -le 4 && "$2" =~ ^[A-Za-z0-9._-]+$ && ${4:-1} =~ ^[1-9][0-9]*$ ]] || usage
  waiters "$2" "$3" "${4:-}"
  exit 0
fi
if [ "${1:-}" = "--queue" ]; then
  [[ $# -eq 2 && "$2" = heavy ]] || usage
  queue
  exit 0
fi
if [ "${1:-}" = "--prioritize" ]; then
  [[ $# -eq 4 && "$2" = heavy ]] || usage
  prioritize "$3" "$4"
  exit $?
fi
while :; do
  case "${1:-}" in
    --slots) slots=${2:-}; [ -n "$slots" ] || usage; shift 2 2>/dev/null || usage ;;
    --wait-seconds) wait_seconds=${2:-}; [ -n "$wait_seconds" ] || usage; shift 2 2>/dev/null || usage ;;
    --exclusive) exclusive=1; shift ;;
    --drain-command) draining=1; shift ;;
    --stack-ticket) stack_ticket=${2:-}; [ -n "$stack_ticket" ] || usage; shift 2 ;;
    --stack-head) stack_head=${2:-}; [[ "$stack_head" =~ ^[0-9a-f]{40}$ ]] || usage; shift 2 ;;
    --stack-node) stack_node=${2:-}; [ -n "$stack_node" ] || usage; shift 2 2>/dev/null || usage ;;
    --disk-node) preflight_node=${2:-}; [ -n "$preflight_node" ] || usage; shift 2 2>/dev/null || usage ;;
    --preflight-node) stack_node=${2:-}; preflight_node=${2:-}; [ -n "$preflight_node" ] || usage; shift 2 2>/dev/null || usage ;;
    --admission-note) admission_note=${2:-}; [ -n "$admission_note" ] || usage; shift 2 2>/dev/null || usage ;;
    --queue-scope) queue_scope=${2:-}; [ -n "$queue_scope" ] || usage; shift 2 2>/dev/null || usage ;;
    *) break ;;
  esac
done
case "$wait_seconds" in *[!0-9]*) usage ;; esac
[ $# -ge 3 ] || usage
name=$1 owner=$2
shift 2
case "$name" in '' | *[!A-Za-z0-9._-]*) usage ;; esac
if [ -z "$slots" ]; then
  case "$name" in
    heavy) slots=$(host_heavy_slots || observed_heavy_slots) ;;
    medium) slots=2 ;;
    *) slots=1 ;;
  esac
fi
[[ "$slots" =~ ^[1-9][0-9]*$ ]] || usage
[ -z "$exclusive" ] || [ "$name" = heavy ] || usage
case "$admission_note" in *$'\n'*) usage ;; esac
local_stack_owner() {
  if [[ ${1##*/} == node && ${2:-} -ef "$(dirname "$0")/capture-command.mjs" ]]; then shift 4; fi
  [[ ${1##*/} == node && ${3:-} == run && ${2:-} -ef "$stack_node" ]]
}
# The stack lease tests the named commit; without one it would silently test whatever HEAD is checked out.
if [ -n "$stack_node" ] && [ -z "$stack_head" ] && ! local_stack_owner "$@"; then
  echo "slot-lock: a shared e2e stack lane needs --stack-head <sha> (fleet.sh --expected-head); nothing started" >&2
  exit 78
fi
case "$queue_scope" in *$'\n'* | *$'\t'*) usage ;; esac

mkdir -p "$lock_root"
slot_born=$(slot_start_of "$$")
if [ -z "$slot_born" ]; then
  echo "slot-lock: cannot read its process birth time" >&2
  exit 2
fi
lock=
wait_dir=
exclusive_dir="$lock_root/heavy-capture.fence"
exclusive_held=
e2e_lock="$(cd "$(dirname "$0")" && pwd)/../../../lib/vibe/scripts/e2e-lock.mjs"
wait_reason=

# A heavy waiter queues outside every slot: it takes none while the checkout's reload fence, or for a stack lane or an
# exclusive run the shared e2e stack, would keep the run waiting inside it. An unreadable answer never holds a run back.
# The queue is bounded by SLOT_LOCK_STACK_WAIT_SECONDS (default 3600, the e2e lock's own wait); past it the run is admitted
# and the e2e lock decides, so a holder that never leaves refuses the run instead of queueing it forever.
stack_wait=${SLOT_LOCK_STACK_WAIT_SECONDS:-3600}
case "$stack_wait" in ''|*[!0-9]*) stack_wait=3600 ;; esac
busy_since=
heavy_wait_busy() {
  local verdict=
  wait_reason=
  [ -f "$e2e_lock" ] || return 1
  verdict=$(node "$e2e_lock" heavy-wait "$@" </dev/null 2>/dev/null) || true
  case "$verdict" in
    "BUSY "*)
      busy_since=${busy_since:-$SECONDS}
      if [ $((SECONDS - busy_since)) -ge "$((10#$stack_wait))" ]; then return 1; fi
      wait_reason=${verdict#BUSY }
      return 0 ;;
  esac
  busy_since=
  return 1
}

# A published capture fence drains the heavy slots, then the medium ones, before admitting a capture. Medium lanes
# keep starting while a heavy lane or the e2e stack still holds the capture back: $exclusive_dir/medium-open says so. A fence
# without it, such as one an earlier release published, holds medium lanes back too.
# Ordinary lanes check again after taking their slot so concurrent arrivals cannot cross the fence.
# The shell creates a pid file empty and then writes it, so only a recorded pid can prove its holder dead.
prune_dead_holder() {
  local holder=
  IFS= read -r holder 2>/dev/null <"$1/pid"
  [[ "$holder" =~ ^[1-9][0-9]*$ ]] || return 0
  if ! kill -0 "$holder" 2>/dev/null; then rm -rf "$1"; fi
}

# Take a directory that only one process may create. The mkdir of Rust coreutils 0.10 (Ubuntu 26.04) can exit 0 for a
# directory that another process created at the same moment, so the line that -v prints for a created one decides.
create_once() { [ -n "$(mkdir -v "$1" 2>/dev/null)" ]; }

clear_waiter() {
  [ -n "$wait_dir" ] || return 0
  rm -f "$wait_dir/queue" "$wait_dir/critical"
  # A promotion racing with admission can only link into the old wait directory.
  if ! rmdir "$wait_dir" 2>/dev/null; then rm -f "$wait_dir/critical"; rmdir "$wait_dir"; fi
  wait_dir=
}

# Whether a published capture fence holds this lane back.
fenced() {
  case "$name" in
    heavy) [ -d "$exclusive_dir" ] ;;
    medium) [ -d "$exclusive_dir" ] && [ ! -e "$exclusive_dir/medium-open" ] ;;
    *) return 1 ;;
  esac
}

acquire() {
  local n candidate critical_reason=
  if [[ "$name" == heavy || "$name" == medium ]] && [ -z "$exclusive" ] && ancestor_holds_slot; then return 0; fi
  if [[ "$name" == heavy || "$name" == medium ]]; then
    prune_dead_holder "$exclusive_dir"
    if [ -n "$exclusive" ]; then
      if [ -z "$exclusive_held" ]; then
        create_once "$exclusive_dir" || return 1
        exclusive_held=1
        : >"$exclusive_dir/medium-open"
        printf '%s\n' "$$" >"$exclusive_dir/pid"
      fi
      for candidate in "$lock_root"/heavy-[0-9]*.lock; do
        prune_dead_holder "$candidate"
        [ ! -d "$candidate" ] || return 1
      done
      if [ -e "$exclusive_dir/medium-open" ]; then
        heavy_wait_busy --stack && return 1
        rm -f "$exclusive_dir/medium-open"
      fi
      for candidate in "$lock_root"/medium-[0-9]*.lock; do
        prune_dead_holder "$candidate"
        [ ! -d "$candidate" ] || return 1
      done
    elif fenced; then
      return 1
    fi
  fi
  if [ "$name" = heavy ]; then
    if [ -n "$stack_node$exclusive" ]; then heavy_wait_busy --stack && return 1
    else heavy_wait_busy && return 1
    fi
  fi
  for n in $(seq 1 "$slots"); do
    if [ "$name" = heavy ] && [ -z "$exclusive" ] && critical_precedes "$n"; then continue; fi
    candidate="$lock_root/$name-$n.lock"
    prune_dead_holder "$candidate"
    if create_once "$candidate"; then
      if [ -z "$exclusive" ] &&
          { fenced ||
            { [ "$name" = heavy ] && critical_precedes "$n"; }; }; then
        rmdir "$candidate"
        return 1
      fi
      printf '%s\n' "$slot_born" >"$candidate/process-start"
      pwd -P >"$candidate/cwd"
      if [ -n "$wait_dir" ] && [ -f "$wait_dir/critical" ]; then IFS= read -r critical_reason <"$wait_dir/critical"; fi
      printf '%s pid %s since %s%s%s\n' "$owner" $$ "$(date '+%Y-%m-%d %H:%M')" "${admission_note:+; $admission_note}" "${critical_reason:+; critical path: $critical_reason}" >"$candidate/owner"
      if [ -n "$critical_reason" ]; then printf 'slot-lock: admitted %s as critical path (%s)\n' "$owner" "$critical_reason" >&2; fi
      echo $$ >"$candidate/pid"
      lock=$candidate
      return 0
    fi
  done
  return 1
}

child=
admitting=
release() {
  trap 'drain_interrupted=1' INT TERM HUP
  [ -n "$child" ] && kill "$child" 2>/dev/null
  # A trapped signal can interrupt wait before the child exits. Keep the slot until the drain finishes.
  if [ -n "$child" ] && [ -n "$admitting$draining" ]; then
    while :; do
      drain_interrupted=
      wait "$child" 2>/dev/null
      [ -n "$drain_interrupted" ] || break
    done
  fi
  # Preserve the original exit status while removing ownership records.
  trap '' INT TERM HUP
  if [ -n "$lock" ]; then
    if [ "$name" = heavy ]; then
      date +%s >"$lock/released-at" && mv "$lock/released-at" "${lock%.lock}.free"
    fi
    rm -rf "$lock"
  fi
  if [ -n "$exclusive_held" ]; then rm -rf "$exclusive_dir"; fi
  clear_waiter
}
trap release EXIT
exit_on_signals() {
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
}
exit_on_signals

waiting_at=$SECONDS
until acquire; do
  sleep_for=$poll
  if [ -n "$wait_seconds" ]; then
    remaining=$((10#$wait_seconds - (SECONDS - waiting_at)))
    if [ "$remaining" -le 0 ]; then
      echo "slot-lock: admission deadline exceeded for $name" >&2
      exit 75
    fi
    case "$sleep_for" in
      *[!0-9]*) ;;
      *) if [ "$remaining" -lt "$sleep_for" ]; then sleep_for=$remaining; fi ;;
    esac
  fi
  if [ "$name" = heavy ] && [ -z "$wait_dir" ]; then
    wait_dir=$(mktemp -d "$lock_root/$name-$$-XXXXXX") || exit 2
    # The directory is published only after its identity and capacity are recorded.
    cadence=$(awk -v poll="$poll" 'BEGIN { n = int(poll); print (n >= 1 ? n + (n < poll) : 1) }')
    label=${owner//$'\t'/ }
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$$" "$slots" "$slot_born" "${queue_scope:-${FLEET_PROGRAM:-direct}}" "$(date +%s)" "$cadence" "${label//$'\n'/ }" >"$wait_dir/queue"
    mv "$wait_dir" "$wait_dir.wait" || exit 2
    wait_dir=$wait_dir.wait
  fi
  echo "slot-lock: $name busy ($(holders "$name")${wait_reason:+; $wait_reason}); waiting ${poll}s" >&2
  sleep "$sleep_for"
done
clear_waiter
# The admitted command and its children are inside this machine-wide reservation (e2e-lock.mjs honors it otherwise).
if [ -n "$exclusive_held" ]; then export SLOT_LOCK_EXCLUSIVE_PID=$$; fi

if [ "$name" = heavy ] && [ -n "$lock" ]; then
  here=$(cd "$(dirname "$0")" && pwd)
  admitting=1
  node "$here/../../vibe/scripts/owned-state.mjs" admit-heavy "$lock" "$$" "$owner" "$slots" </dev/null >/dev/null &
  child=$!
  wait "$child"
  status=$?
  child= admitting=
  [ "$status" -eq 0 ] || exit "$status"
fi

# Admission is read only and executes while this slot is held, immediately
# before the child. A failed probe releases the slot through the EXIT trap.
if [ -n "$preflight_node" ]; then
  node "$preflight_node" check <&0
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "slot-lock: containerized E2E disk admission refused the command" >&2
    exit 78
  fi
fi
if [ -n "$stack_node" ]; then
  # Keep the machine-wide stack lease until the admitted command exits.
  if ! local_stack_owner "$@"; then
    ticket_args=()
    if [ -n "$stack_ticket" ]; then ticket_args=(--ticket "$stack_ticket"); fi
    set -- node "$stack_node" run --head "$stack_head" --owner "$owner" --label "$owner" ${ticket_args[@]+"${ticket_args[@]}"} -- "$@"
  fi
fi

# The command runs in the background so a signal reaches the traps at once instead of after it exits;
# the explicit <&0 keeps its stdin, which bash would otherwise point at /dev/null for a background job.
started=$SECONDS
# A signal between the start of the command and the record of its pid waits for that record, or the command would outlive its slot.
signalled=
trap 'signalled=130' INT
trap 'signalled=143' TERM
trap 'signalled=129' HUP
# Codex exec with a prompt argument must see EOF even when the slot's parent still has stdin open.
# A lone dash explicitly selects stdin and retains the usual pipe.
if codex_prompt_argument "$@"; then
  "$@" </dev/null &
else
  "$@" <&0 &
fi
child=$!
exit_on_signals
[ -z "$signalled" ] || exit "$signalled"
wait "$child"
status=$?
child=
if [ "$status" -ne 0 ] && [ $((SECONDS - started)) -le 5 ]; then
  printf 'slot-lock: worker command failed immediately after slot grant (exit %s):' "$status" >&2
  printf ' %q' "$@" >&2
  printf '\n' >&2
fi
exit "$status"
