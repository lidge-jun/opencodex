#!/usr/bin/env bash
# Read the labels that ask for more than the default pull request checks.
#
#   ci:full     the five full Ubuntu shards instead of `test changed`, for any changed path
#   ci:windows  the Windows shards
#   ci:macos    the macOS shards
#
# The labels come from the API at run time. "Re-run all jobs" repeats the original event, so
# github.event.pull_request.labels would still hold the labels from before.
#
# With --unchanged "full=<bool> windows=<bool> macos=<bool>" it compares the labels with that earlier
# reading and fails on a difference, instead of writing outputs.
#
# Inputs (environment): EVENT_NAME, PR_NUMBER, GH_TOKEN, GITHUB_REPOSITORY, GITHUB_OUTPUT.
# Outputs: full, windows and macos, each true or false. All are false outside pull requests.
# Failure contract: an API error, an empty answer or a malformed one fails the job. It never reads
# as "no label", because the requested jobs would then be skipped under a green check.
set -euo pipefail

earlier=""
if [ "${1:-}" = "--unchanged" ] && [ "$#" -eq 2 ]; then
  earlier="$2"
  if [[ ! "$earlier" =~ ^full=(true|false)\ windows=(true|false)\ macos=(true|false)$ ]]; then
    echo "::error::The earlier reading of the labels is malformed" >&2
    exit 1
  fi
elif [ "$#" -ne 0 ]; then
  echo "::error::usage: pull-request-labels.sh [--unchanged <reading>]" >&2
  exit 64
fi
[ -n "$earlier" ] || : "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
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
for lane in full windows macos; do
  if grep -Fxq "ci:$lane" <<< "$names"; then wanted=true; else wanted=false; fi
  reading="${reading:+$reading }$lane=$wanted"
  [ -n "$earlier" ] || echo "$lane=$wanted" >> "$GITHUB_OUTPUT"
  echo "ci:$lane label: $wanted"
done

if [ -n "$earlier" ] && [ "$reading" != "$earlier" ]; then
  echo "::error::The labels changed after this run had read them ($earlier, now $reading). Use Re-run all jobs." >&2
  exit 1
fi
