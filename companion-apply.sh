#!/usr/bin/env bash
set -euo pipefail

patch_file="${1:?patch file}"
expected_base="${2:?base commit}"
expected_tree="${3:?source tree}"
expected_branch="${4:?branch}"
author_name="${5:?author name}"
author_email="${6:?author email}"
subject='ISS-15204: Publish authenticated test lane receipts'

test "${CLAUDE_CODE_REMOTE:-}" = true
git switch -c "$expected_branch" "$expected_base"
git apply --check --index "$patch_file"
git apply --index "$patch_file"
test "$(git write-tree)" = "$expected_tree"
mapfile -d '' changed < <(git diff --cached --name-only -z "$expected_base")
test "${#changed[@]}" -gt 0
for file in "${changed[@]}"; do
  case "$file" in
    scripts/lint/*|scripts/test-affected.sh) ;;
    *) printf 'Unexpected companion file %s\n' "$file" >&2; exit 1 ;;
  esac
done
pnpm install --frozen-lockfile
pnpm exec biome check "${changed[@]}"
pnpm exec tsc --noEmit -p scripts/lint/tsconfig.json
pnpm exec vitest run scripts/lint/test-lanes-receipt.test.ts scripts/lint/report-test-lanes-cli.test.ts scripts/lint/report-test-lanes-e2e-env.test.ts scripts/lint/test-lanes-run.test.ts scripts/lint/test-lane-caps.test.ts scripts/lint/desktop-test-lanes.test.ts
message_file=$(mktemp)
trap 'rm -f "$message_file"' EXIT
printf '%s\n' "$subject" > "$message_file"
git -c user.name="$author_name" -c user.email="$author_email" commit -F "$message_file"
test "$(git show -s --format=%B HEAD | sed '/^$/d')" = "$subject"
test "$(git rev-parse HEAD^{tree})" = "$expected_tree"
test "$(git rev-parse HEAD^)" = "$expected_base"
test -z "$(git status --porcelain)"
head=$(git rev-parse HEAD)
git push -u origin "$expected_branch"
test "$(git ls-remote origin "refs/heads/$expected_branch" | cut -f1)" = "$head"
printf 'ISS15204_COMPANION_HEAD %s %s\n' "$head" "$expected_tree"
pnpm test:lanes
lane_exit=0
pnpm test:lanes --exec || lane_exit=$?
test "$(git rev-parse HEAD)" = "$head"
test -z "$(git status --porcelain)"
printf 'ISS15204_COMPANION_LANES %s %s\n' "$head" "$lane_exit"
exit "$lane_exit"
