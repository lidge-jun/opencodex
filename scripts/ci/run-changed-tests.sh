#!/usr/bin/env bash
# Pull-request fast lane (`test changed` in ci.yml).
#
# Runs the tests closest to this pull request's diff against the merge commit's first parent (the
# base tip), up to a time budget. scripts/ci/affected-tests.ts chooses them and writes to the job
# summary how many it deferred. The full Ubuntu shards are skipped on such a pull request, and the
# manual dev dispatch after each merged batch (MAINTAINERS.md "Batched merges") runs every test.
set -euo pipefail

# The selection is about four minutes on a hosted runner. This bounds one that hangs.
export OCX_TEST_MAIN_TIMEOUT_MS="${OCX_TEST_MAIN_TIMEOUT_MS:-900000}"

base="$(git rev-parse --verify --quiet 'HEAD^1^{commit}' || true)"
if [ -z "$base" ]; then
  echo "::error::run-changed-tests.sh needs the merge commit's first parent; check out with fetch-depth: 2." >&2
  exit 1
fi
echo "selecting tests against ${base}"

list="$(mktemp)"
trap 'rm -f "$list"' EXIT
bun scripts/ci/affected-tests.ts --base "$base" > "$list"

files=()
while IFS= read -r file; do
  [ -z "$file" ] || files+=("$file")
done < "$list"
if [ "${#files[@]}" -eq 0 ]; then
  echo "::error::the selection is empty, although the ratchet tests always belong to it." >&2
  exit 1
fi

# The same per-test timeout as the batched CI shards.
bun scripts/test.ts --timeout 60000 "${files[@]}"
