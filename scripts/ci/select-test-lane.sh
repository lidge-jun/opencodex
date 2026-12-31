#!/usr/bin/env bash
# Choose a pull request's test lane (changes.outputs.fast in ci.yml).
#
# fast=true (Stage 1): the pull request runs `static`, `gates` (affected GUI tests) and
# `test changed` (the tests closest to the diff, up to a time budget) instead of the four
# full Ubuntu shards.
# fast=false (Stage 2 / Stage 3): keeps the four full Ubuntu shards and full GUI tests.
# It is false on every event other than pull_request, on an out-of-scope pull request,
# when the pull request carries `ci:full` or `ci:train`, and when the diff touches an
# input the import graph cannot follow (the harness itself, golden fixtures read as
# data, the toolchain or the dependency set).
#
# Inputs (environment): EVENT_NAME, CI_SCOPE (true|false), FULL_LABEL
# (true|false), TRAIN_LABEL (true|false, default false), GITHUB_OUTPUT.
# The diff is treated strictly as data.
# Failure contract: invalid inputs or a failing git diff fail the job; a
# missing base parent cannot be scanned, so it selects the full lane.
set -euo pipefail

: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
event="${EVENT_NAME:-}"

emit() {
  printf 'fast=%s\n' "$1" >> "$GITHUB_OUTPUT"
  printf 'test lane: %s (%s)\n' "$([ "$1" = true ] && echo fast || echo full)" "$2"
  if [ "$event" = "pull_request" ] && [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    if [ "$1" = "true" ]; then
      printf '**Stage 1 fast test lane**: static + gates + `test changed`. Add `ci:train` (Stage 2) or `ci:full` to run the four full Ubuntu shards.\n' >> "$GITHUB_STEP_SUMMARY"
    else
      printf '**Full test lane** (%s).\n' "$2" >> "$GITHUB_STEP_SUMMARY"
    fi
  fi
}

if [ "$event" != "pull_request" ]; then
  emit false "event ${event:-unset} keeps the full suite"
  exit 0
fi

train_label="${TRAIN_LABEL:-false}"
for pair in "CI_SCOPE=${CI_SCOPE:-}" "FULL_LABEL=${FULL_LABEL:-}" "TRAIN_LABEL=${train_label}"; do
  case "${pair#*=}" in
    true|false) ;;
    *)
      printf '::error::%s was %q, expected true or false\n' "${pair%%=*}" "${pair#*=}"
      exit 1
      ;;
  esac
done

if [ "$CI_SCOPE" != "true" ]; then
  emit false "out of the ci scope"
  exit 0
fi
if [ "$FULL_LABEL" = "true" ]; then
  emit false "ci:full label"
  exit 0
fi
if [ "$train_label" = "true" ]; then
  emit false "ci:train label"
  exit 0
fi
if ! git rev-parse --verify --quiet 'HEAD^1^{commit}' >/dev/null; then
  emit false "no base parent to diff"
  exit 0
fi

changed="$(mktemp)"
trap 'rm -f "$changed" "$changed.lane"' EXIT
git diff --name-only 'HEAD^1' HEAD -- > "$changed"

# The file-size baseline changes whenever a large file shrinks. Its readers always run in the fast lane
# (scripts/ci/affected-tests.ts), so it does not select the full one.
status=0
grep -Ev '^tests/fixtures/file-size-baseline\.json$' "$changed" > "$changed.lane" || status=$?
if [ "$status" -gt 1 ]; then
  echo "::error::grep failed while selecting the test lane (exit $status)" >&2
  exit 1
fi

# Anchored extended regexes over repository-relative paths.
full_lane_paths='^(\.github/(workflows|actions|scripts)/|scripts/ci/|scripts/test(\.ts$|-[^/]*\.ts$)|tests/preload\.ts$|tests/fixtures/|\.oxlintrc\.json$|bunfig\.toml$|tsconfig\.json$|package\.json$|bun\.lock$|gui/package\.json$|gui/bun\.lock$)'
status=0
grep -Eq "$full_lane_paths" "$changed.lane" || status=$?
case "$status" in
  0)
    emit false "harness, fixture, toolchain or dependency change"
    exit 0
    ;;
  1) ;;
  *)
    echo "::error::grep failed while selecting the test lane (exit $status)" >&2
    exit 1
    ;;
esac

emit true "tests closest to the change"
