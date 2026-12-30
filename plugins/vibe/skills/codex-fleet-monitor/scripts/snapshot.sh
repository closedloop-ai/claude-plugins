#!/bin/zsh
# Usage: snapshot.sh <workDir>. One line per watched item; any changed line is an event.
# With RECOVER=1 (watch.sh sets it) it first runs a recover.mjs pass on each machine that has sessions.
# State files of PRs no longer in prs.txt are removed. prs.txt lines are `<owner/repo> <number> [<writer>]`.
# <workDir> is a fleet home (its active program), a program dir or a flat work dir; work-dir.mjs resolves it.
K=${0:A:h}; env_lines=$(node $K/work-dir.mjs sh ${1:?workDir}) || exit 2; eval "$env_lines"
: ${STALL_SECONDS:=720} ${BOT_LOGIN_REGEX:=vercel|codex|github-actions|copilot|bot} ${REMOTE_SHELL:=zsh -lic}
: > $W/live.txt
HIGH=${USAGE_HIGH_PERCENT:-${MOVE_AT_PERCENT:-}}
# Timing lines go to the full snapshot even when a command is read via a
# substitution. They are telemetry, so watch.sh ignores them for wakeups.
zmodload zsh/datetime
exec 3>&1
timed() {
  local name=$1 start=$EPOCHREALTIME rc
  shift
  "$@"; rc=$?
  local outcome="exit=$rc"
  [[ $rc = 124 ]] && outcome=TIMED-OUT
  printf 'snapshot-step %s %.3fs %s\n' "$name" "$(( EPOCHREALTIME - start ))" "$outcome" >&3
  return $rc
}
bounded_remote() {
  local name=$1 seconds=$2
  shift 2
  timed "$name" node "$K/../../vibe/scripts/run-bounded.mjs" "$seconds"     ssh -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=5 -o ServerAliveCountMax=2 "$@"
}
# Ships the scripts (ratelimit.mjs and recover.mjs import liveness.mjs) to REMOTE_HOST and runs one there.
# The recovery settings travel as environment; CONTINUE_PROMPT_FILE there is REMOTE_CONTINUE_PROMPT_FILE.
remote_node() {
  local probe=${1:r} seconds=25
  case "$probe" in
    recover|liveness) seconds=60 ;;
  esac
  local d=$REMOTE_STATE_DIR/.fleet-monitor
  local e="USAGE_HIGH_PERCENT=$HIGH AUTO_RESTART_DAEMON=${AUTO_RESTART_DAEMON:-} RECOVERY_BACKOFF_SECONDS=${${RECOVERY_BACKOFF_SECONDS:-}// /,}"
  e+=" RESTART_COOLDOWN_SECONDS=${RESTART_COOLDOWN_SECONDS:-} CONTINUE_PROMPT_FILE=${REMOTE_CONTINUE_PROMPT_FILE:-}"
  e+=" PASS_TIMEOUT_SECONDS=${PASS_TIMEOUT_SECONDS:-} LOG_MAX_BYTES=${LOG_MAX_BYTES:-} SUPERVISOR_RSS_CAP_MB=${SUPERVISOR_RSS_CAP_MB:-}"
  e+=" CODEX_MODEL=${CODEX_MODEL:-} CODEX_EFFORT=${CODEX_EFFORT:-}"
  e+=" CLAUDE_USAGE_SECONDS=${CLAUDE_USAGE_SECONDS:-} CLAUDE_USAGE_TIMEOUT_SECONDS=${CLAUDE_USAGE_TIMEOUT_SECONDS:-}"
  local m=$d/plugins/vibe/skills/codex-fleet-monitor/scripts
  local invoke="env $e node $m/$*"
  local ship=(skills/codex-fleet-monitor/scripts/{liveness,ratelimit,recover,usage-state,work-dir}.mjs)
  [ "$1" = hook-approval.mjs ] && ship+=(skills/codex-fleet-monitor/scripts/hook-approval.mjs)
  [ "$1" = docker-disk.mjs ] && ship+=(skills/codex-fleet-monitor/scripts/docker-disk.mjs)
  [ "$1" = claude-usage.mjs ] && ship+=(skills/codex-fleet-monitor/scripts/claude-usage.mjs)
  if [ "$1" = skill-freshness.mjs ]; then
    ship+=(skills/fleet-orchestrator/scripts/skill-freshness.mjs)
    shift
    # Resolve outside env: a bare `env VAR=...` would print the process environment.
    # The remote host runs the vibe of this one's own name (vibe or vibe-generic).
    local own; own=$(jq -er .name $K/../../../.codex-plugin/plugin.json) || return 2
    [[ $own =~ '^[a-z0-9-]+$' ]] || return 2
    invoke='root=$(codex plugin list --json | jq -er '\''.installed[] | select(.name == "'$own'" and .installed == true and .enabled == true) | .source.path'\'' | head -n 1); test -n "$root" && '
    invoke+="env $e node $d/plugins/vibe/skills/fleet-orchestrator/scripts/skill-freshness.mjs $* --plugin-root \"\$root\""
  fi
  # These scripts go laid out as a checkout (plugins/vibe), which shared/ship-plugins.mjs stages.
  local stage; stage=$(timed "remote-$probe-package" node "$K/../../vibe/scripts/run-bounded.mjs" 8 node $K/../../../shared/ship-plugins.mjs $ship) || return 2
  COPYFILE_DISABLE=1 tar -chf - -C $stage ${(f)"$(<$stage/files)"} 2>/dev/null | bounded_remote "remote-$probe" "$seconds" \
    ${REMOTE_HOST:?set REMOTE_HOST} "mkdir -p $d && tar -C $d -xf - && $REMOTE_SHELL ${(q)invoke}" 2>/dev/null
  local exit_status=$?
  rm -rf $stage
  return $exit_status
}
# A failed gh call prints nothing; keep the last non-empty value for that key so a blip is not an event.
keep() { local f=$W/keep-${1//[^A-Za-z0-9_-]/_}.txt; if [ -n "$2" ]; then echo "$2" > $f; echo "$2"; elif [ -f $f ]; then cat $f; fi; }
# "requests <where> <count> <newest file>" from a newest-first listing command.
requests() {
  local where=$1 out; shift
  if out=$("$@" 2>/dev/null); then printf '%s' "$out" | awk -v w=$where 'NR==1{f=$0} END{print "requests", w, NR, (NR ? f : "-")}'
  else echo "requests $where UNREADABLE"; fi
}
# Keep historical board records without scheduling recovery, session wakes or PR polls for retired writers.
retired=""
[ -f "$W/board.json" ] && retired=$(node $K/../../fleet-orchestrator/scripts/board.mjs "$W" watch-exclusions 2>/dev/null)
retired_writers=$(printf '%s\n' "$retired" | awk '$1=="writer"{print $2}')
retired_prs=$(printf '%s\n' "$retired" | awk '$1=="pr"{print $2" "$3}')
# "<where> <name>" reads <stateDir>/<name>.json; "<where> <label> <threadId>" names the thread directly.
# Finished board rows can still have session files. Keep them out of recovery and liveness.
if [ -f "$W/board.json" ]; then
  done_writers=$(jq -r '(.writers // {}) | to_entries[] |
    select((.value.status // "" | ascii_upcase | gsub("^\\s+|\\s+$"; "")) == "DONE") | .key' "$W/board.json") || exit 2
  retired_writers+=$'\n'"$done_writers"
fi
selected_sessions() {
  [ -f "$W/sessions.txt" ] || return 0
  skip="$retired_writers" side="$1" awk '
    BEGIN { n=split(ENVIRON["skip"], a, "\n"); for (i=1; i<=n; i++) old[a[i]]=1 }
    $1==ENVIRON["side"] && !old[$2] { printf "%s ", (NF>=3 ? $2"="$3 : $2) }
  ' "$W/sessions.txt"
}
L=$(selected_sessions local) && R=$(selected_sessions remote) || exit 2
if [ "${RECOVER:-}" = 1 ]; then
  [ -n "${L// }" ] && AUTO_RESTART_DAEMON=${AUTO_RESTART_DAEMON:-} RECOVERY_BACKOFF_SECONDS=${RECOVERY_BACKOFF_SECONDS:-} \
    RESTART_COOLDOWN_SECONDS=${RESTART_COOLDOWN_SECONDS:-} CONTINUE_PROMPT_FILE=${CONTINUE_PROMPT_FILE:-} \
    PASS_TIMEOUT_SECONDS=${PASS_TIMEOUT_SECONDS:-} LOG_MAX_BYTES=${LOG_MAX_BYTES:-} \
    timed local-recover node $K/recover.mjs ${LOCAL_STATE_DIR:?set LOCAL_STATE_DIR} ${=L} >/dev/null 2>&1
  [ -n "${R// }" ] && remote_node recover.mjs $REMOTE_STATE_DIR $R >/dev/null
fi
if [ -n "${L// }" ]; then
  SUPERVISOR_RSS_CAP_MB=${SUPERVISOR_RSS_CAP_MB:-} timed local-recovery-report node $K/recover.mjs --report $LOCAL_STATE_DIR local
  CODEX_MODEL=${CODEX_MODEL:-} CODEX_EFFORT=${CODEX_EFFORT:-} timed local-liveness node $K/liveness.mjs ${LOCAL_STATE_DIR:?set LOCAL_STATE_DIR} ${=L} | sed 's/^/local /' >> $W/live.txt
  timed local-skill-freshness node $K/../../fleet-orchestrator/scripts/skill-freshness.mjs watch-lines $LOCAL_STATE_DIR ${=L}
fi
if [ -n "${R// }" ]; then
  out=$(remote_node recover.mjs --report $REMOTE_STATE_DIR remote); echo "${out:-recovery remote unreadable}"
  out=$(remote_node liveness.mjs $REMOTE_STATE_DIR $R)
  if [ -n "$out" ]; then echo "$out" | sed 's/^/remote /' >> $W/live.txt
  else echo "session remote $REMOTE_HOST UNREACHABLE"; fi
  remote_node skill-freshness.mjs watch-lines $REMOTE_STATE_DIR $R
fi
# Record a transport failure that happened before ratelimit.mjs could return its own failed reading.
record_usage_readfail() {
  local runtime=$1 machine=$2 source=$3 read_at line
  read_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  line="$runtime-usage $machine unreadable READFAIL read=$read_at source=$source"
  jq -cn --arg runtime "$runtime" --arg machine "$machine" --arg source "$source" --arg readAt "$read_at" --arg line "$line" \
    '{runtime:$runtime,machine:$machine,source:$source,status:"readfail",readAt:$readAt,line:$line}' | \
    node $K/usage-state.mjs record-json $W >/dev/null
  echo "$line"
}
# A Codex vibe or vibe-core update can leave vibe-core's hooks unapproved, and with them every vibe guard;
# each machine's line appears once per installed version change and only when a hook needs approval.
timed local-hook-approval node $K/hook-approval.mjs local $W 2>/dev/null
[ -n "${REMOTE_HOST:-}" ] && remote_node hook-approval.mjs remote $REMOTE_STATE_DIR/.fleet-monitor
# A local ledger lock past its threshold stays visible on each snapshot.
timed local-cloud-lock node "$K/watcher.mjs" "$W" --cloud-lock
# Read only this program's slot failures. Remote runs publish on the execution host even after SSH disconnects.
if [[ -d $W/events/slots || -d $W/.fleet-slot-runs/pending ]]; then
  timed local-slot-events node "$K/../../fleet-orchestrator/scripts/slot-run.mjs" events "$W"
fi
if [[ -f $W/.fleet-slot-runs/remote-watch && -n ${REMOTE_HOST:-} && -n ${REMOTE_STATE_DIR:-} ]]; then
  slot_script="$REMOTE_STATE_DIR/.fleet-orchestrator.current/plugins/vibe/skills/fleet-orchestrator/scripts/slot-run.mjs"
  slot_program=${REMOTE_STATE_DIR:h}
  slot_runs="$REMOTE_STATE_DIR/.fleet-orchestrator-runtime/slot-runs"
  slot_command="node ${(q)slot_script} events ${(q)slot_program} ${(q)slot_runs}"
  if ! bounded_remote remote-slot-events 25 "$REMOTE_HOST" "$REMOTE_SHELL ${(q)slot_command}"; then
    echo "slot remote events unreadable"
  fi
fi
# Docker backing-disk free bytes per machine (docker-disk.mjs); a probe that answers nothing is still a line.
out=$(timed local-docker-disk node $K/docker-disk.mjs local 2>/dev/null); echo "${out:-docker-disk local UNREADABLE(probe failed)}"
if [ -n "${REMOTE_HOST:-}" ]; then
  out=$(remote_node docker-disk.mjs remote); echo "${out:-docker-disk remote UNREADABLE(no answer from $REMOTE_HOST)}"
fi
codex_json=$(USAGE_HIGH_PERCENT=$HIGH timed local-codex-usage node $K/ratelimit.mjs local --json --source snapshot --work-dir $W 2>/dev/null)
if [ -n "$codex_json" ]; then echo "$codex_json" | jq -r .line; else record_usage_readfail codex local snapshot; fi
[ "${CLAUDE_USAGE:-1}" = 0 ] || USAGE_HIGH_PERCENT=$HIGH CLAUDE_USAGE_SECONDS=${CLAUDE_USAGE_SECONDS:-} CLAUDE_USAGE_TIMEOUT_SECONDS=${CLAUDE_USAGE_TIMEOUT_SECONDS:-} timed local-claude-usage node $K/claude-usage.mjs $W local --source snapshot 2>/dev/null
if [ -n "${REMOTE_HOST:-}" ]; then
  remote_usage_dir=${REMOTE_FLEET_HOME:+$REMOTE_FLEET_HOME/programs/$FLEET_PROGRAM}; remote_usage_dir=${remote_usage_dir:-$REMOTE_STATE_DIR}
  out=$(remote_node ratelimit.mjs remote --json --source snapshot --work-dir $remote_usage_dir)
  if [ -n "$out" ]; then
    print -r -- "$out" | node $K/usage-state.mjs record-json $W >/dev/null
    print -r -- "$out" | jq -r .line
  else record_usage_readfail codex remote snapshot; fi
  # Each configured machine's Claude is read too, so a Claude writer can be routed to either machine.
  if [ "${CLAUDE_USAGE:-1}" != 0 ]; then
    out=$(remote_node claude-usage.mjs $remote_usage_dir remote --source snapshot --json)
    if [ -n "$out" ] && print -r -- "$out" | jq -e .line >/dev/null 2>&1; then
      print -r -- "$out" | jq -e .reading >/dev/null 2>&1 && print -r -- "$out" | jq -c .reading | node $K/usage-state.mjs record-json $W >/dev/null
      print -r -- "$out" | jq -r .line
    else record_usage_readfail claude remote snapshot; fi
  fi
fi
# Stable flags only: the last-good time changes only after a successful read, so failed retries do not wake every tick.
node $K/usage-state.mjs watch-lines $W 2>/dev/null
if [ -n "${REQUESTS_DIR:-}" ]; then requests local ls -t $REQUESTS_DIR; fi
if [ -n "${REMOTE_REQUESTS_DIR:-}" ]; then requests remote bounded_remote remote-requests 25 ${REMOTE_HOST:?set REMOTE_HOST} "ls -t $REMOTE_REQUESTS_DIR"; fi
zsh $K/classify.sh $W/item-history.txt $STALL_SECONDS ${QUESTION_SECONDS:-900} < $W/live.txt
# Late questions, unacknowledged answers and scope changes, and a writer whose worktree has not moved since a scope
# change (fleet-orchestrator's board.mjs) are lines too: a pane writer once missed an answer and two scope additions
# for two hours while nothing woke its orchestrator (2026-10-26).
[ -f $W/board.json ] && node $K/../../fleet-orchestrator/scripts/board.mjs $W watch-lines 2>/dev/null
# The watch set is prs.txt plus every open PR in WATCH_NEW_PR_REPOS that PR_SEARCH lists or that
# WATCH_PR_AUTHOR (default the gh account) opened, whatever its branch prefix: a hand-kept prs.txt once held
# only merged PRs while a writer sat silent for 1h40m on two live ones, so STALE-PR never ran on them.
# A PR another chat owns is never added or reported: one listed in prs-ignore.txt, or in another program's prs.txt
# in the same fleet home. Discovery once put a PR another chat was shepherding in this fleet's watch set.
touch $W/prs.txt
others=$({ cat $W/prs-ignore.txt; [ -n "$FLEET_HOME" ] && for p in $FLEET_HOME/programs/*/prs.txt(N); do [ $p != $W/prs.txt ] && cat $p; done } 2>/dev/null | awk '{print $1" "$2}')
for r in ${=WATCH_NEW_PR_REPOS}; do
  op=$(timed pr-discovery gh pr list -R $r --state open --search "${PR_SEARCH:-}" --json number --jq '.[].number' 2>/dev/null | sort -n | tr '\n' ' ')
  echo "open-prs $r $(keep open-$r "$op")"
  mine=$(timed pr-own-list gh pr list -R $r --state open --author "${WATCH_PR_AUTHOR:-@me}" --json number --jq '.[].number' 2>/dev/null)
  for n in ${=op} ${(f)mine}; do
    [[ $'\n'$others$'\n' == *$'\n'"$r $n"$'\n'* || $'\n'$retired_prs$'\n' == *$'\n'"${(L)r} $n"$'\n'* ]] && continue
    grep -Eq "^$r $n( |\$)" $W/prs.txt || echo "$r $n" >> $W/prs.txt
  done
done
# keep-<field>-<repo>-<n>, merge-<repo>-<n> and checks-<repo>-<n> files of a PR that left prs.txt are removed.
prune_pr_state() {
  local -A live; local r n f rest
  [ -f $W/prs.txt ] && while read r n _; do [ -n "$n" ] && live[${r//[^A-Za-z0-9_-]/_}-$n]=1 && live[${r//\//_}-$n]=1; done < $W/prs.txt
  for f in $W/keep-(st|c|v|i|t|ck|pu)-*.txt(N) $W/merge-*.txt(N) $W/checks-*.txt(N); do
    rest=${${f:t:r}#keep-}; rest=${rest#*-}
    [ -n "${live[$rest]:-}" ] || rm -f $f
  done
}
prune_pr_state
[ -s $W/prs.txt ] || exit 0
ME=${MY_GH_LOGIN:-$(timed pr-user gh api user --jq .login 2>/dev/null)}
skip="(.user.login==\"$ME\" or (.user.login|test(\"$BOT_LOGIN_REGEX\";\"i\")))"
THREADS='query($o:String!,$n:String!,$p:Int!){repository(owner:$o,name:$n){pullRequest(number:$p){reviewThreads(first:100){nodes{isResolved}}}}}'
done_prs=()
while read r n owner; do
  [ -z "$n" ] && continue
  [[ $'\n'$others$'\n' == *$'\n'"$r $n"$'\n'* || $'\n'$retired_prs$'\n' == *$'\n'"${(L)r} $n"$'\n'* ]] && continue
  st=$(timed pr-state gh pr view $n -R $r --json state,headRefOid,reviewDecision,mergeable --jq '"\(.state) \(.headRefOid[0:8]) \(.reviewDecision) \(.mergeable)"' 2>/dev/null); st=$(keep st-$r-$n "$st")
  m=${st##* }; k=$W/merge-${r//\//_}-$n.txt
  # GitHub reports UNKNOWN while it recomputes; keep the last known value so it does not flap.
  if [ "$m" = UNKNOWN ] && [ -f $k ]; then m=$(cat $k); else echo $m > $k; fi
  st="${st% *} $m"
  c=$(timed pr-comments gh api "repos/$r/issues/$n/comments" --jq "[.[]|select($skip|not)]|length" 2>/dev/null); c=$(keep c-$r-$n "$c")
  v=$(timed pr-reviews gh api "repos/$r/pulls/$n/reviews" --jq "[.[]|select($skip|not)]|length" 2>/dev/null); v=$(keep v-$r-$n "$v")
  i=$(timed pr-inline gh api "repos/$r/pulls/$n/comments" --jq "[.[]|select($skip|not)]|length" 2>/dev/null); i=$(keep i-$r-$n "$i")
  # Unresolved review threads block a merge on their own, with approvals and auto-merge in place; approved PRs once
  # sat blocked for hours while their writers waited for auto-merge, so the block is its own word on the line.
  t=$(timed pr-review-threads gh api graphql -f query="$THREADS" -F o=${r%%/*} -F n=${r#*/} -F p=$n --jq '[.data.repository.pullRequest.reviewThreads.nodes[]|select(.isResolved|not)]|length' 2>/dev/null); t=$(keep t-$r-$n "$t")
  ck=$(timed pr-checks gh pr checks $n -R $r 2>/dev/null | awk -F'\t' '{print $2}' | sort | uniq -c | tr -s ' ' | tr '\n' ',')
  # Report only settled results: while any check is pending, repeat the last settled value. An empty
  # answer (a failed call, or GitHub re-listing the checks) repeats the last printed value instead.
  kc=$W/checks-${r//\//_}-$n.txt
  if [ -z "$ck" ]; then ck=$(keep ck-$r-$n "")
  elif [[ "$ck" == *pending* ]]; then ck=$(keep ck-$r-$n "$(cat $kc 2>/dev/null) (running)")
  else echo "$ck" > $kc; ck=$(keep ck-$r-$n "$ck"); fi
  blocked=; [[ ${st%% *} == OPEN && ${t:-0} -gt 0 ]] && blocked=" BLOCKED(unresolved threads) ACTION(verify replies and resolve eligible threads)"
  # An open PR that needs its writer (threads, a conflict, a draft, a failed check) with no push for
  # STALE_PR_SECONDS is STALE-PR, however busy the writer looks: one sat 6 hours on 5 threads with no push.
  pu=$(timed pr-last-push gh pr view $n -R $r --json isDraft,commits --jq '"\(.isDraft) \(.commits[-1].commit.committedDate)"' 2>/dev/null); pu=$(keep pu-$r-$n "$pu")
  stale=; pushed=0
  [[ -n ${pu#* } ]] && TZ=UTC strftime -r -s pushed '%Y-%m-%dT%H:%M:%SZ' "${pu#* }" 2>/dev/null
  if [[ ${st%% *} == OPEN && $pushed -gt 0 && $(( EPOCHSECONDS - pushed )) -ge ${STALE_PR_SECONDS:-2700} ]] &&
     [[ ${t:-0} -gt 0 || $m == CONFLICTING || ${pu%% *} == true || $ck == *fail* ]]; then
    stale=" STALE-PR(no push for ${STALE_PR_SECONDS:-2700}s+${owner:+ owner=$owner})"
  fi
  # Reconcile PR decisions before dropping a terminal pull from the watch set.
  if [[ ${st%% *} == (MERGED|CLOSED) ]]; then
    if [ -f "$W/pr-decisions.json" ] && ! node "$K/../../fleet-orchestrator/scripts/board.mjs" "$W" close-pr-decisions --repo "$r" --pr "$n"; then
      echo "PARKED-PR-TERMINAL-UNKNOWN $r#$n"
    else
      done_prs+=("$r $n")
    fi
  fi
  echo "pr $r#$n $st comments=$c reviews=$v inline=$i threads=$t checks=$ck$blocked$stale"
done < $W/prs.txt
for d in $done_prs; do
  # Retain the identity before retiring it so settled closure can recheck the live PR.
  grep -Fxq -- "$d" "$W/terminal-prs.txt" 2>/dev/null || print -r -- "$d" >> "$W/terminal-prs.txt" || exit 1
  awk -v pr="$d" '$1 " " $2 != pr' "$W/prs.txt" > "$W/prs.txt.tmp" && mv "$W/prs.txt.tmp" "$W/prs.txt" || exit 1
done
