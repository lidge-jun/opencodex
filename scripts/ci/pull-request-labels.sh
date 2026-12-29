#!/usr/bin/env bash
# Read the labels that control pull request CI lanes and slice reuse.
#
#   ci:full      the four full Ubuntu shards + full GUI tests instead of `test changed`, for any path
#   ci:train     Stage 2 batched train lane: full Ubuntu shards + full GUI tests + Windows when sensitive
#   ci:windows   the Windows shards
#   ci:macos     the macOS shards
#   ci:no-reuse  force 100% fresh execution (disable PR-scoped incremental slice reuse)
#
# The labels come from the API at run time. "Re-run all jobs" repeats the original event, so
# github.event.pull_request.labels would still hold the labels from before.
#
# With --unchanged "full=<bool> train=<bool> windows=<bool> macos=<bool> no_reuse=<bool>" it compares
# the labels with that earlier reading and fails on a difference, instead of writing outputs.
#
# Inputs (environment): EVENT_NAME, PR_NUMBER, GH_TOKEN, GITHUB_REPOSITORY, GITHUB_OUTPUT.
# Outputs: full, train, windows, macos, and no_reuse, each true or false. All are false outside pull requests.
# Failure contract: an API error, an empty answer or a malformed one fails the job. It never reads
# as "no label", because the requested jobs would then be skipped under a green check.
set -euo pipefail

earlier=""
only_no_reuse=""
if [ "${1:-}" = "--unchanged" ] && [ "$#" -eq 2 ]; then
  earlier="$2"
  if [[ ! "$earlier" =~ ^full=(true|false)\ train=(true|false)\ windows=(true|false)\ macos=(true|false)\ no_reuse=(true|false)$ ]]; then
    echo "::error::The earlier reading of the labels is malformed" >&2
    exit 1
  fi
elif [ "${1:-}" = "--unchanged-no-reuse" ] && [ "$#" -eq 2 ]; then
  only_no_reuse="$2"
  if [[ ! "$only_no_reuse" =~ ^(true|false)$ ]]; then
    echo "::error::The earlier reading of ci:no-reuse is malformed" >&2
    exit 1
  fi
elif [ "$#" -ne 0 ]; then
  echo "::error::usage: pull-request-labels.sh [--unchanged <reading> | --unchanged-no-reuse <true|false>]" >&2
  exit 64
fi
[ -n "$earlier" ] || [ -n "$only_no_reuse" ] || : "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
names=""
if [ "${EVENT_NAME:-}" = "pull_request" ]; then
  if [[ ! "${PR_NUMBER:-}" =~ ^[1-9][0-9]*$ ]]; then
    echo "::error::PR_NUMBER must be a pull request number" >&2
    exit 1
  fi
  # One JSON array per page.
  names="$(gh api --paginate "repos/$GITHUB_REPOSITORY/issues/$PR_NUMBER/labels?per_page=100" | jq -rs '
    if length == 0 or any(.[]; type != "array") then error("unexpected labels answer") else .[][] end
    | if (.name | type) == "string" then .name else error("a label without a name") end')"
fi

reading=""
current_no_reuse=false
for spec in "full:ci:full" "train:ci:train" "windows:ci:windows" "macos:ci:macos" "no_reuse:ci:no-reuse"; do
  key="${spec%%:*}"
  label="${spec#*:}"
  if grep -Fxq "$label" <<< "$names"; then wanted=true; else wanted=false; fi
  if [ "$key" = "no_reuse" ]; then current_no_reuse="$wanted"; fi
  reading="${reading:+$reading }$key=$wanted"
  [ -n "$earlier" ] || [ -n "$only_no_reuse" ] || echo "$key=$wanted" >> "$GITHUB_OUTPUT"
  echo "$label label: $wanted"
done

if [ -n "$earlier" ] && [ "$reading" != "$earlier" ]; then
  echo "::error::The labels changed after this run had read them ($earlier, now $reading). Use Re-run all jobs." >&2
  exit 1
fi
if [ -n "$only_no_reuse" ] && [ "$current_no_reuse" != "$only_no_reuse" ]; then
  echo "::error::ci:no-reuse changed after this run had read it (was $only_no_reuse, now $current_no_reuse). Use Re-run all jobs." >&2
  exit 1
fi
