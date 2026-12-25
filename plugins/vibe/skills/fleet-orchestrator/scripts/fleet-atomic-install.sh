#!/usr/bin/env bash
# Publish one complete staged plugin generation and atomically switch its pointer. Each call also clears a few old
# generations: under the lock it only renames them into <target>.generations/.removed, and the next call deletes them
# before it asks for the lock, so no call waits for another one's delete.
set -euo pipefail

KEEP_NEWEST=5              # generations kept whatever their age, the current one included
KEEP_SECONDS=86400         # kept this long after a newer generation replaced it
STAGE_MINUTES=60           # a staging folder younger than this may still be unpacking
REMOVE_LIMIT=20            # folders one call moves aside, less those still waiting for their delete
DELETE_SECONDS=3           # after this one call starts no further delete
GENERATION_NAME='^generation-[0-9]+-[0-9]+$'

cleanup_note() { echo "fleet atomic install: $1; the install itself is not affected" >&2; }

# True for a name this script or the shipping shell created: one generation, or a staging folder of this target.
removable_name() {
  local pid=${1#"${target##*/}.ship."}
  [[ $1 =~ $GENERATION_NAME ]] && return 0
  [ "$pid" != "$1" ] && [[ $pid =~ ^[0-9]+$ ]]
}

# Delete what earlier calls moved aside. Nothing in there has a user left, so this needs no lock.
delete_removed() {
  local removed=$1 folder started=$SECONDS failed=0
  [ -d "$removed" ] && [ ! -L "$removed" ] && [ ! -L "${removed%/*}" ] || return 0
  for folder in "$removed"/*; do
    if [ ! -d "$folder" ] || [ -L "$folder" ] || ! removable_name "${folder##*/}"; then continue; fi
    [ $((SECONDS - started)) -lt "$DELETE_SECONDS" ] || break
    rm -rf "$folder" 2>/dev/null || [ ! -e "$folder" ] || failed=$((failed + 1))
  done
  [ "$failed" -eq 0 ] || cleanup_note "$failed old copies could not be deleted"
}

# Move aside the generations nobody uses and the staging folders whose shell is gone, oldest first. A generation in the
# process list or in a session record beside the target stays; when either cannot be read, everything stays.
retire_unused() {
  local removed=$generations/.removed folder pid name names stages='' processes records=() used found=0 waiting=0 left
  if [ -L "$generations" ] || [ -L "$removed" ]; then cleanup_note "old copies were kept: their folder is a symlink"; return 0; fi
  for folder in "$removed"/*; do [ ! -e "$folder" ] || waiting=$((waiting + 1)); done
  left=$((REMOVE_LIMIT - waiting))
  [ "$left" -gt 0 ] || return 0

  # A generation stops being current when the next one is created, so its age counts from that one's name, not its own:
  # a command that read the pointer just before a switch keeps its copy for the whole of KEEP_SECONDS.
  names=$(find "$generations" -mindepth 1 -maxdepth 1 -type d -name 'generation-*' | sed 's|.*/||' | grep -E "$GENERATION_NAME" |
    sort -t- -k2,2nr -k3,3nr | awk -F- -v current="${1##*/}" -v newest="$KEEP_NEWEST" -v before="$(($(date +%s) - KEEP_SECONDS))" '
      NR > newest && replaced < before && $0 != current { old[++count] = $0 }
      { replaced = $2 }
      END { while (count) print old[count--] }')
  while IFS= read -r folder; do
    if [ -n "$folder" ] && removable_name "${folder##*/}"; then stages+="${folder##*/}"$'\n'; fi
  done < <(find "${target%/*}/" -mindepth 1 -maxdepth 1 -type d -name "${target##*/}.ship.*" -mmin "+$STAGE_MINUTES")
  [ -n "$names$stages" ] || return 0

  # Read who uses what only after the candidates are known.
  processes=$(ps -Aww -o pid= -o command= 2>/dev/null) || processes=
  if ! grep -qE "^ *$$ " <<< "$processes"; then cleanup_note "old copies were kept: the process list could not be read"; return 0; fi
  for folder in "${target%/*}"/*.json "${target%/*}"/.*.json; do [ ! -e "$folder" ] || records+=("$folder"); done
  # Read as bytes: a damaged record must still show the copy it names.
  used=$(LC_ALL=C grep -aoE 'generation-[0-9]+-[0-9]+' <<< "$processes") || found=$?
  if [ "$found" -gt 1 ]; then cleanup_note "old copies were kept: the process list could not be read"; return 0; fi
  if [ "${#records[@]}" -gt 0 ]; then
    found=0
    used+=$'\n'$(LC_ALL=C grep -aohE 'generation-[0-9]+-[0-9]+' "${records[@]}" 2>/dev/null) || found=$?
    if [ "$found" -gt 1 ]; then cleanup_note "old copies were kept: a session record could not be read"; return 0; fi
  fi
  # One pass over all candidates, because copies in use are the oldest and every call meets them again.
  # shellcheck disable=SC2001 # bash 3.2 takes minutes to replace text in a string this long
  names=$({ sed 's/^/used /' <<< "$used"; printf '%s\n' "$names"; } | awk -v left="$left" '
    $1 == "used" { inuse[$2] = 1; next }
    $1 != "" && !($1 in inuse) && count < left { count++; print }')

  mkdir -p "$removed" 2>/dev/null || { cleanup_note "old copies were kept: they could not be moved aside"; return 0; }
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    [ "$left" -gt 0 ] || break
    if [[ $name =~ $GENERATION_NAME ]]; then
      folder=$generations/$name
    else
      folder=${target%/*}/$name pid=${name##*.}
      if grep -qE "^ *$pid " <<< "$processes" || grep -qF "$name" <<< "$processes"; then continue; fi
    fi
    [ ! -e "$removed/$name" ] || continue
    mv "$folder" "$removed/$name" 2>/dev/null || { cleanup_note "an old copy could not be moved aside"; return 0; }
    left=$((left - 1))
  done <<< "$names"$'\n'"$stages"
}

if [ "${1:-}" != --locked ]; then
  [ "$#" -eq 2 ] || { echo "usage: fleet-atomic-install.sh <stage> <target>" >&2; exit 2; }
  stage=$1 target=$2 lock=$2.ship-lock
  (set +e; delete_removed "$target.generations/.removed") >&2 || true
  if command -v flock >/dev/null 2>&1; then
    exec flock -x -w 30 "$lock" bash "$0" --locked "$stage" "$target"
  elif command -v lockf >/dev/null 2>&1; then
    exec lockf -k -t 30 "$lock" bash "$0" --locked "$stage" "$target"
  fi
  echo "fleet atomic install: this host has neither flock nor lockf" >&2
  exit 75
fi
[ "$#" -eq 3 ] || { echo "fleet atomic install: malformed locked invocation" >&2; exit 2; }
shift
stage=$1 target=$2 pointer=$2.current generations=$2.generations
[ -f "$stage/files" ] || { echo "fleet atomic install: staged files manifest is missing" >&2; exit 2; }
[ ! -L "$stage" ] && [ -d "$stage" ] || { echo "fleet atomic install: stage must be a real directory" >&2; exit 2; }
[ -z "$(find "$stage" -type l -print -quit)" ] || { echo "fleet atomic install: staged symlinks are not allowed" >&2; exit 2; }
while IFS= read -r relative; do
  case "$relative" in ''|/*|../*|*/../*|*/..) echo "fleet atomic install: invalid staged path: $relative" >&2; exit 2;; esac
  [ -f "$stage/$relative" ] || { echo "fleet atomic install: staged file is missing: $relative" >&2; exit 2; }
done < "$stage/files"
mkdir -p "$generations"
cleanup() {
  rm -rf "$stage"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

current=
if [ -L "$pointer" ]; then
  current=$(readlink "$pointer")
  [ -d "$current" ] || { echo "fleet atomic install: current generation is missing" >&2; exit 2; }
elif [ -e "$pointer" ]; then
  echo "fleet atomic install: current pointer is not a symlink" >&2
  exit 2
fi

trees_equal() {
  [ -n "$current" ] || return 1
  local source_file relative stage_count=0 current_count
  while IFS= read -r -d '' source_file; do
    relative=${source_file#"$stage"/}
    [ -f "$current/$relative" ] && cmp -s "$source_file" "$current/$relative" || return 1
    stage_count=$((stage_count + 1))
  done < <(find "$stage" -type f ! -path "$stage/files" -print0)
  current_count=$(find "$current" -type f ! -path "$current/files" | wc -l | tr -d ' ')
  [ "$stage_count" -eq "$current_count" ]
}

if trees_equal; then
  printf '%s\n' "$current"
  (set +e; retire_unused "$current") >&2 || true
  exit 0
fi

generation=$generations/generation-$(date +%s)-$$
mv "$stage" "$generation"
temporary=$pointer.ship.$$
ln -s "$generation" "$temporary"
if mv -fT "$temporary" "$pointer" 2>/dev/null; then
  : # GNU mv replaces the symlink itself with -T.
elif mv -fh "$temporary" "$pointer" 2>/dev/null; then
  : # BSD mv replaces the symlink itself with -h.
else
  rm -f "$temporary"
  echo "fleet atomic install: could not switch the generation pointer" >&2
  exit 1
fi
printf '%s\n' "$generation"
(set +e; retire_unused "$generation") >&2 || true
