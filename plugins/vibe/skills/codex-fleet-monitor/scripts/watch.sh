#!/bin/zsh
# Usage: watch.sh <workDir> [intervalSeconds]. Exits with the diff on the first change, or with HEARTBEAT
# after HEARTBEAT_SECONDS (default 1800) without change while program work is live.
# <workDir> resolves through work-dir.mjs, so a fleet home watches its active program's dir.
# The watch loop uses zsh glob qualifiers even when the caller invokes this file with bash.
if [ -z "${ZSH_VERSION:-}" ]; then exec zsh "$0" "$@"; fi
K=${0:A:h}; I=${2:-120}; H=${HEARTBEAT_SECONDS:-}
env_lines=$(node $K/work-dir.mjs sh ${1:?workDir}) || exit 2; eval "$env_lines"
H=${H:-${HEARTBEAT_SECONDS:-1800}}; T=$(( H / I )); (( T < 1 )) && T=1
S=${WATCH_SNAPSHOT:-$K/snapshot.sh}
gap_script="$K/../../../lib/codex-fleet-monitor/scripts/watch-gap.mjs"
# An unreadable clock has no endpoint. Never pass it to shell arithmetic as epoch zero.
read_clock() {
  timestamp=$(date +%s) && [[ $timestamp == <0-9999999999> ]] || timestamp=''
}
sample_tick() {
  local start=$1 end=$2
  local -a windows
  # The filenames carry the clock window, so order them by epoch without following journal links.
  windows=( "$W"/watch-window.*.pending(N^/n) )
  if [[ -n $start && -n $end ]] && (( end - start > I + 120 )); then
    # Retire the window only after the helper commits it or saves it for retry.
    MAX_LOAD_PER_CORE=${MAX_LOAD_PER_CORE:-1.5} node "$gap_script" "$W" "$start" "$end" "$(uname -s)" "$windows[1]" "$base_gap" || return 1
    sampled_gap=1
  elif (( ${#windows} )); then
    node "$gap_script" publish "$W" "$windows[1]" "$base_gap"
  fi
  tick_start=$end
}
snapshot() {
  local recover=${1:-0} event digest current read_status worker_check finding
  if (( recover )); then
    current=$(RECOVER=1 zsh $S $W)
    read_status=$?
    read_clock
    sample_tick "$tick_start" "$timestamp"
  else
    current=$(zsh $S $W)
    read_status=$?
  fi
  snapshot_ok=1
  if (( read_status )); then
    print -u2 "watch.sh: snapshot check failed (exit $read_status); keeping the last good snapshot"
    snapshot_ok=0
  elif (( recover )) && [[ $current == *'codex-usage '* || $current == *'docker-disk '* ]]; then
    if ! current=$(print -r -- "$current" | probe_failures "$base_fleet") || [[ -z $current ]]; then
      print -u2 "watch.sh: probe check failed; keeping the last good snapshot"
      snapshot_ok=0
    fi
  fi
  # Refresh independent signals even when the snapshot itself cannot be trusted.
  if (( !snapshot_ok )); then
    current=$(print -r -- "$base_fleet" | sed -e '/^event /d' -e '/^watch-load-gap /d' -e '/^WORKER-CHECK-/d')
  fi
  fleet=$current
  # A gap the host's load explains is held as a note: shown in the full snapshot, never an EVENT by itself.
  if [[ -s $W/watch-load-gap ]]; then fleet+=${fleet:+$'\n'}$(<"$W/watch-load-gap"); fi
  for event in $W/events/*(.N); do
    if [[ ${event:t} == worktree-cleanup.md ]]; then
      while IFS= read -r finding; do
        [[ $finding == '- '*': CLEANUP-FAILED '* ]] && fleet+=$'\n'"event worktree-cleanup.md ${finding#- }"
      done < "$event"
      continue
    fi
    digest=$(cksum < "$event")
    fleet+=$'\n'"event ${event:t} ${digest%% *}"
    [[ ${event:t} == worker-check(|-error).md ]] || continue
    while IFS= read -r finding || [[ -n $finding ]]; do
      [[ $finding == '- '?* ]] && fleet+=$'\n'"event ${event:t} ${finding#- }"
    done < "$event"
  done
  # A program's recurring worker check (fleet-home.mjs schedules it) whose heartbeat is missing, stale or failing is a line
  # too; watcher.mjs prints it with no age, so it changes only with the state.
  if [[ -n $FLEET_HOME ]]; then
    worker_check=$(node "$K/watcher.mjs" "$W" --worker-check 2>/dev/null)
    if [[ -n $worker_check ]]; then fleet+=$'\n'"$worker_check"; fi
  fi
  read_gap "$recover"
}
read_gap() {
  local recover=$1 queued
  gap=$base_gap
  if (( recover )) && [[ -f $W/watch-gap ]]; then
    { IFS= read -r gap; IFS= read -r queued; } < "$W/watch-gap"
  fi
  if (( recover )); then
    if [[ -n $prepared_gap && $prepared_gap != "$written_gap" ]]; then gap=$prepared_gap; fi
    local -a pending
    pending=( "$W"/watch-sleep.*.retry(N.) )
    if [[ -n $queued ]] || (( ${#pending} )); then node "$gap_script" retry "$W" "${pending[@]}"; fi
  fi
  now=$fleet
  if [[ -n $gap ]]; then now+=${now:+$'\n'}"$gap"; fi
}
# A late final write belongs to this arm. A short tail can also push an otherwise ordinary tick over tolerance.
sample_final_gap() {
  read_clock
  local end=$timestamp start=$tick_start
  if [[ -z $start || -z $end ]]; then tick_start=$end; return 1; fi
  if (( !sampled_gap )) && [[ -n $iteration_start ]]; then start=$iteration_start; fi
  (( end - start > I + 120 )) || return 1
  sample_tick "$start" "$end" || return 2
  read_gap 1
}
# Keep telemetry in the full snapshot while comparing only material changes.
snapshot_key() {
  print -r -- "$1" | LC_ALL=C sed -E \
    -e '/^snapshot-step /d' \
    -e '/^(watch-load-gap |work-active |event worktree-cleanup\.md [0-9]+$)/d' \
    -e '/^(claude-usage|usage claude)( |$)/d' \
    -e '/^usage [^ ]+ [^ ]+ READFAIL /d' \
    -e '/^usage codex [^ ]+ READFAIL,STALE last-good=none$/d' \
    -e '/^codex-usage [^ ]+ (unreadable READFAIL|[^ ]+ unknown|under[^ ]+ ok)( |$)/d' \
    -e '/^codex-usage /s/ read=[^ ]+ source=[^ ]+//' \
    -e '/^docker-disk /s/ free=[^ ]+//' \
    -e '/^docker-disk [^ ]+ (ok|UNREADABLE.*)( |$)/{/ consecutive=2$/!d;}'
}
# Preserve material bands through transient misses and mark the second consecutive disk miss.
probe_failures() {
  previous="$1" awk 'BEGIN {
    count=split(ENVIRON["previous"], lines, "\n")
    for (i=1; i<=count; i++) {
      if (lines[i] ~ /^codex-usage [^ ]+ [^ ]+ [^ ]+/ && lines[i] !~ /^codex-usage [^ ]+ (unreadable READFAIL|[^ ]+ unknown)/) {
        split(lines[i], fields, " "); codex[fields[2]]=lines[i]
      }
      if (lines[i] ~ /^docker-disk [^ ]+ (UNREADABLE|LOW)/) {
        split(lines[i], fields, " ")
        if (fields[3] == "LOW") low[fields[2]]=lines[i]
        else missed[fields[2]]=1
      }
    }
  } /^codex-usage [^ ]+ (unreadable READFAIL|[^ ]+ unknown)/ && ($2 in codex) { print codex[$2] }
  /^docker-disk [^ ]+ UNREADABLE/ && missed[$2] {
    print $0 " consecutive=2"; next
  } /^docker-disk [^ ]+ UNREADABLE/ && ($2 in low) { print low[$2] }
  { print }'
}
short_gap() { [[ $1 =~ ' WATCH-GAP [1-9]m$' ]]; }
heartbeat_due() {
  [[ $1 -ge $T ]] || return 1
  # Unknown activity still gets a heartbeat. A process read failure must never hide work.
  node "$K/watch-activity.mjs" "$W" <<< "$2"
  [[ $? != 1 ]]
}
watch_usage() {
  local before=$1 current=$2
  shift 2
  printf '%s\0%s' "$before" "$current" | node "$K/watch-usage-state.mjs" "$W" "$@"
}
watch_visible() {
  local visible=$1
  if [ -f "$W/board.json" ]; then
    visible=$(print -r -- "$visible" | node "$K/../../fleet-orchestrator/scripts/writer-retirement.mjs" "$W/board.json")
  fi
  if [[ $visible != *'board UNREADY-COMMIT '* ]]; then
    print -r -- "$visible"
    return
  fi
  print -r -- "$visible" | awk '
    { lines[NR]=$0 }
    $1=="session" && $2=="local" && ($4=="RUN" || $4 ~ /^STALLED\(/) { running[$3]=1 }
    END {
      for (i=1; i<=NR; i++) {
        split(lines[i], fields, " ")
        if (fields[1]=="board" && fields[2]=="UNREADY-COMMIT" && running[fields[3]]) continue
        print lines[i]
      }
    }'
}
# One watcher per work dir. A second copy (one started with `&` in a foreground shell, then started again)
# double-reports every event and outlives the turn that started it, so it is refused, not run.
# The guard file is held while a start judges, clears and takes the lock, so two starts never both take it.
lock=$W/watch.lock
# Take a directory that only one process may create. The mkdir of Rust coreutils 0.10 (Ubuntu 26.04) can exit 0 for a
# directory that another process created at the same moment, so the line that -v prints for a created one decides.
create_once() { [ -n "$(mkdir -v "$1" 2>/dev/null)" ]; }
zmodload zsh/system && : >> $lock.guard && zsystem flock -t 10 -f guard $lock.guard || {
  print -u2 "watch.sh: another watcher start for $W holds $lock.guard; start this one again in a few seconds"
  exit 3
}
if ! create_once $lock; then
  # A lock without a pid may belong to a start that has not written it yet, so it gets a second to appear.
  for _ in {1..10}; do
    other=$(cat $lock/pid 2>/dev/null)
    [ -n "$other" ] && break
    sleep 0.1
  done
  if [ -n "$other" ] && [ "$other" -gt 1 ] && kill -0 $other 2>/dev/null; then
    print -u2 "watch.sh: watcher pid $other already runs for $W; read its events when it exits, then start it again with your harness's background option (run_in_background), never with &. A detached copy reports to nobody: stop it with 'node <vibe plugin>/hooks/kill-guard.mjs own $other' and 'kill $other' as two steps, then wait out its sleep tick before starting it again"
    exit 3
  fi
  rm -rf $lock; create_once $lock || exit 3
fi
print $$ > $lock/pid
zsystem flock -u $guard
trap 'if [[ $(cat "$lock/pid" 2>/dev/null) == $$ ]]; then rm -f "$lock/pid" "$lock/last-snapshot.tmp" && rmdir "$lock"; fi' EXIT
trap 'exit 143' TERM HUP INT
# watcher.json records this watcher's pid and last tick, and its exit, so watcher.mjs can tell a lapsed watcher.
started=$(date -u +%Y-%m-%dT%H:%M:%SZ)
identity=$(node --input-type=module -e 'const {readProcessIdentity} = await import(process.argv[1]); const id = readProcessIdentity(Number(process.argv[2])); if (!id) process.exit(1); console.log(JSON.stringify(id));' "$K/../../../shared/process-identity.mjs" $$) || exit 2
beat() {
  local stamp=$(date -u +%Y-%m-%dT%H:%M:%SZ) extra=''
  if [[ $1 == exited ]]; then extra=",\"exitedAt\":\"$stamp\""; fi
  print -r -- "{\"pid\":$$,\"identity\":$identity,\"startedAt\":\"$started\",\"lastTickAt\":\"$stamp\",\"intervalSeconds\":$I$extra}" > $W/watcher.json.tmp && mv $W/watcher.json.tmp $W/watcher.json
}
# Only this generation's own lock and watcher row are retired; a successor's are left alone.
finish_watch() {
  [[ $(cat "$lock/pid" 2>/dev/null) == $$ ]] || return
  local row=$(cat "$W/watcher.json" 2>/dev/null)
  if [[ "$row" == "{\"pid\":$$,\"identity\":$identity,\"startedAt\":\"$started\","* ]]; then
    beat exited
  fi
  rm -f "$lock/pid" "$lock/last-snapshot.tmp" && rmdir "$lock"
}
trap 'finish_watch' EXIT
acknowledge() {
  local file=${2:-$W/last-snapshot.txt} staged=$lock/last-snapshot.tmp
  if [[ ! -d $file ]] && echo "$1" > "$staged" && mv "$staged" "$file" && cmp -s "$file" <(echo "$1"); then return 0; fi
  print -u2 "watch.sh: could not acknowledge snapshot in $file"
  return 1
}
beat
read_clock; tick_start=$timestamp
# A documented fleet-baseline reset must keep the last delivered gap distinct from a pending publication.
gap_ack=$W/watch-gap-ack
if [[ ! -f $gap_ack ]]; then
  base_gap=''
  if [[ -s $W/last-snapshot.txt ]]; then base_gap=$(sed -n '/^watch-gap /p' "$W/last-snapshot.txt"); fi
  acknowledge "$base_gap" "$gap_ack" || exit 1
fi
# A legacy one-line record is the last delivered window. Matching preparation and delivery lines retire
# the exact gap. A preparation without the third line remains retryable.
{ IFS= read -r base_gap || exit 1
  IFS= read -r prepared_gap
  IFS= read -r written_gap || written_gap=''
} < "$gap_ack" || exit 1
if [[ -n $prepared_gap && $written_gap == "$prepared_gap" ]]; then base_gap=$written_gap; fi
# First-arm incidents and pre-payload failures stay pending until their diff reaches the operator.
initial_baseline() {
  sed -E -e '/^board (INCIDENT|QUESTION-UNANSWERED) /d' -e '/^slot .* before payload: /d' \
    -e '/^event worktree-cleanup\.md .*: CLEANUP-FAILED /d' \
    -e '/^codex-usage .*(HIGH\(| LIMIT)/d' -e '/^claude-usage .*=(HIGH\()/d' \
    -e '/^docker-disk [^ ]+ LOW/d'
}
seed_baseline() {
  base_fleet=$(printf "%s\n" "$fleet" | initial_baseline)
  if [ ! -e "$W/last-snapshot.txt" ]; then watch_usage "$base_fleet" "" reset || exit 2; fi
  baseline_pending=0
}
# Compare against the last snapshot the previous run saw, so a change between runs is still reported.
baseline_pending=0
if [ -s $W/last-snapshot.txt ]; then
  base_fleet=$(sed '/^watch-gap /d' "$W/last-snapshot.txt")
else
  baseline_pending=1
  snapshot
  if (( snapshot_ok )); then
    seed_baseline
    acknowledge "$(printf "%s\n" "$now" | initial_baseline)" || exit 1
  fi
fi
tick_number=0
while true; do
  (( tick_number += 1 ))
  iteration_start=$tick_start; sampled_gap=0
  sleep $I
  # Each tick runs a recovery pass first (recover.mjs), so a transient failure is resumed without you.
  snapshot 1
  if (( snapshot_ok && baseline_pending )); then seed_baseline; fi
  now=$fleet
  if [[ -n $gap ]]; then now+=${now:+$'\n'}"$gap"; fi
  before_visible=$(watch_visible "$base_fleet"); now_visible=$(watch_visible "$fleet")
  usage_events=""
  if [[ -n $fleet ]]; then usage_events=$(watch_usage "$before_visible" "$now_visible") || exit 2; fi
  base_key=$(snapshot_key "$before_visible"); now_key=$(snapshot_key "$now_visible")
  fleet_changed=0; gap_changed=0; key_changed=0
  [[ -n $fleet && $now_key != "$base_key" && $(print -r -- "$now_key" | LC_ALL=C sort) != $(print -r -- "$base_key" | LC_ALL=C sort) ]] && key_changed=1
  (( key_changed )) || [[ -n $usage_events ]] && fleet_changed=1
  [[ -n $gap && $gap != "$base_gap" ]] && gap_changed=1
  beat
  heartbeat=0
  heartbeat_due "$tick_number" "$now_visible" && heartbeat=1
  (( tick_number >= T )) && tick_number=0
  if (( fleet_changed || gap_changed || heartbeat )); then
    beat exited
    snapshot_saved=1
    # On a failed read, only acknowledge independently observed alerts or
    # gaps. The fleet rows in now still come from the last good snapshot.
    if (( snapshot_ok || (!baseline_pending && (fleet_changed || gap_changed)) )) && ! acknowledge "$now"; then
      # The rename may have succeeded. Report the in-memory fleet diff and leave the gap pending.
      sample_final_gap
      (( fleet_changed )) || exit 1
      snapshot_saved=0
      gap_changed=0
    fi
    acknowledged_gap=$gap
    reported_gap=$base_gap
    while (( snapshot_saved )); do
      if [[ $acknowledged_gap != "$reported_gap" ]]; then
        preparation=$base_gap$'\n'$acknowledged_gap
        if ! cmp -s "$gap_ack" <(echo "$preparation") && ! acknowledge "$preparation" "$gap_ack"; then
          acknowledged_gap=$reported_gap
          [[ $reported_gap != "$base_gap" ]] || gap_changed=0
          (( fleet_changed || gap_changed )) || exit 1
          break
        fi
        reported_gap=$acknowledged_gap
      fi
      sample_final_gap
      case $? in
        1) break ;; # The arm is up to date.
        2) (( fleet_changed || gap_changed )) || exit 1; break ;;
      esac
      beat exited
      if [[ $gap != "$acknowledged_gap" ]]; then
        if (( snapshot_ok || !baseline_pending )) && ! acknowledge "$now"; then
          # An ordinary change may already be acknowledged. Emit only that change; the new gap stays pending.
          sample_final_gap
          (( fleet_changed || gap_changed )) || exit 1
          break
        fi
        acknowledged_gap=$gap
        gap_changed=1
      fi
    done
    if (( !fleet_changed && !gap_changed )); then
      echo "HEARTBEAT no change for ${H}s: read every teammate message and each idle writer's question, then re-arm"; echo "$fleet"
      exit 0
    fi
    if (( gap_changed )); then
      # Stage the complete record on the same filesystem before stdout, while file growth can still fail safely.
      delivered=$lock/last-snapshot.tmp
      record=$base_gap$'\n'$acknowledged_gap$'\n'$acknowledged_gap
      if ! { zmodload -F zsh/files b:zf_mv && print -r -- "$record" > "$delivered" && [[ $(<"$delivered") == "$record" ]]; }; then
        (( fleet_changed )) || exit 1
        gap_changed=0
      fi
    fi
    if (( gap_changed )) && short_gap "$acknowledged_gap"; then
      zf_mv -f -- "$delivered" "$gap_ack" || print -r -- "$acknowledged_gap" >> "$gap_ack" || exit 1
      base_gap=$acknowledged_gap
      prepared_gap=$base_gap; written_gap=$base_gap
      gap_changed=0
      if (( !fleet_changed && !heartbeat )); then
        if (( snapshot_ok )); then base_fleet=$fleet; fi
        beat
        continue
      fi
    fi
    if (( !fleet_changed && !gap_changed )); then
      echo "HEARTBEAT no change for ${H}s: read every teammate message and each idle writer's question, then re-arm"; echo "$fleet"
      exit 0
    fi
    # Once the gap event starts, finish its output and retirement before a catchable stop can end this arm.
    if (( gap_changed )); then trap '' TERM HUP INT; fi
    echo EVENT || exit 1
    if (( key_changed )); then diff <(echo "$base_key") <(echo "$now_key") | grep '^[<>]' | sed '/^< board INCIDENT /d'; fi
    if (( fleet_changed )) && [[ -n $usage_events ]]; then print -r -- "$usage_events"; fi
    if (( gap_changed )); then
      # A successful gap write only needs a same-filesystem rename. A failed write leaves the preparation in place.
      print -r -- "> ${acknowledged_gap#watch-gap * }" || exit 1
      # A failed rename leaves the prepared file in place. Its third line independently retires this identity.
      zf_mv -f -- "$delivered" "$gap_ack" || print -r -- "$acknowledged_gap" >> "$gap_ack" || exit 1
    fi
    exit 0
  fi
  if (( snapshot_ok )) && ! acknowledge "$now"; then
    sample_final_gap
    exit 1
  fi
  if (( snapshot_ok )); then base_fleet=$fleet; fi
  base_gap=$gap
done
