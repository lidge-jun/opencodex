#!/usr/bin/env bash
# The `ci` job of ci.yml: did every job that this event asked for succeed, and was every other one skipped?
#
# Inputs (environment): RESULTS (toJSON(needs)), EVENT_NAME, LANE, the CHANGES_* and WANT_* outputs of the
# `changes` job, and GH_TOKEN, GITHUB_REPOSITORY and GITHUB_RUN_ID for the count of the Windows shards.
set -euo pipefail
echo "$RESULTS" | jq .

# This gate used to accept `skipped` from any job, unconditionally, because that is
# how a trigger-scoped job reports when the workflow declines to run it. The cost of
# that shortcut is that it cannot tell "this event did not ask for the job" apart
# from "this event asked and the job never started" — and the second one is real:
# on run 35112645195 a Windows job reported `skipped` with zero steps while the
# aggregate concluded success.
#
# So derive what THIS event asked for, from the same conditions the jobs carry, and
# require `success` from every requested job and `skipped` from every other one.
# Both directions are checked: a job that runs when the gate did not expect it means
# this list and that job's `if:` have drifted, which is worth a human reading.
scoped=requested
if [ "$EVENT_NAME" = "pull_request" ] && [ "$CHANGES_CI" != "true" ]; then
  scoped=not-requested
fi
full_tests=$scoped # the fast lane swaps the shards for test changed; unset = full
changed_tests=not-requested
if [ "$EVENT_NAME" = "pull_request" ] && [ "$scoped" = requested ] && [ "${CHANGES_FAST:-false}" = "true" ]; then
  full_tests=not-requested
  changed_tests=requested
fi
# widget and netns-parity never run on a pull request, and platform-macos only with its label.
# desktop-shell (ubuntu) carries the ordinary scope gate AND the native or
# package-E2E path filters. This mirrors those expressions exactly; where it
# disagrees with the jobs' own `if:`, the gate fails by name instead of demanding
# success from a job that was deliberately left unselected.
native=not-requested
if [ "$EVENT_NAME" != "pull_request" ]; then
  native=requested
fi
macos=$native
if [ "${WANT_MACOS:-false}" = "true" ]; then
  macos=requested
fi
desktop_shell=not-requested
if [ "$EVENT_NAME" != "pull_request" ] || { [ "$CHANGES_CI" = "true" ] && { [ "$CHANGES_NATIVE" = "true" ] || [ "$CHANGES_DESKTOP" = "true" ]; }; }; then
  desktop_shell=requested
fi
packaging=not-requested
if [ "$CHANGES_PACKAGING" = "true" ]; then
  packaging=requested
fi
docs=not-requested
if [ "$CHANGES_DOCS" = "true" ]; then
  docs=requested
fi
setup_action=not-requested
if [ "$CHANGES_SETUP_ACTION" = "true" ]; then
  setup_action=requested
fi
remote_helper=not-requested
if [ "$CHANGES_REMOTE_HELPER" = "true" ]; then
  remote_helper=requested
fi
# docker-smoke and keyring-smoke follow the ci scope, narrowed on a pull request to
# their own filters. Mirrors their `if:` exactly, like desktop_shell above.
docker=$scoped
if [ "$EVENT_NAME" = "pull_request" ] && [ "$CHANGES_DOCKER" != "true" ]; then
  docker=not-requested
fi
keyring=$scoped
if [ "$EVENT_NAME" = "pull_request" ] && [ "$CHANGES_KEYRING" != "true" ]; then
  keyring=not-requested
fi
dispatch=not-requested
windows=not-requested
if [ "$EVENT_NAME" = "schedule" ]; then
  # The nightly safety net is the full lane=all matrix.
  dispatch=requested
  windows=requested
elif [ "$EVENT_NAME" = "workflow_dispatch" ]; then
  # Mirror the diagnostic job allowlist: only lane=macos-control requests the
  # unsharded control; release-gates requests neither suite.
  if [ "$LANE" = "macos-control" ]; then
    dispatch=requested
  fi
  # Only the default/all lane requests the Windows suite shards.
  if [ -z "$LANE" ] || [ "$LANE" = "all" ]; then
    windows=requested
  fi
elif [ "$EVENT_NAME" = "pull_request" ] && [ "${WANT_WINDOWS:-false}" = "true" ]; then
  windows=requested
fi

# One line per job, mirroring that job's own `if:`. Adding a job to this workflow
# without adding it here fails the gate by name rather than passing unnoticed.
GATED_JOBS="changes static test test-changed gates"
GATED_JOBS="$GATED_JOBS platform-macos keyring-smoke docker-smoke npm-global-smoke"
GATED_JOBS="$GATED_JOBS macos-control platform-windows docs-site-build"
GATED_JOBS="$GATED_JOBS widget desktop-shell netns-parity"
GATED_JOBS="$GATED_JOBS setup-action remote-helper"

expected_for() {
  case "$1" in
    changes|static) echo requested ;;
    test) echo "$full_tests" ;;
    test-changed) echo "$changed_tests" ;;
    gates) echo "$scoped" ;;
    docker-smoke) echo "$docker" ;;
    keyring-smoke) echo "$keyring" ;;
    platform-macos) echo "$macos" ;;
    widget|netns-parity) echo "$native" ;;
    desktop-shell) echo "$desktop_shell" ;;
    npm-global-smoke) echo "$packaging" ;;
    docs-site-build) echo "$docs" ;;
    setup-action) echo "$setup_action" ;;
    remote-helper) echo "$remote_helper" ;;
    macos-control) echo "$dispatch" ;;
    platform-windows) echo "$windows" ;;
    *) echo undeclared ;;
  esac
}

bad=""
fail() {
  bad="${bad}$1
"
}

while IFS='=' read -r job result; do
  [ -n "$job" ] || continue
  case "$(expected_for "$job")" in
    undeclared)
      fail "$job has no expectation in this gate; add it here when you add the job" ;;
    requested)
      [ "$result" = "success" ] \
        || fail "$job was requested by $EVENT_NAME but reported '$result'" ;;
    *)
      [ "$result" = "skipped" ] \
        || fail "$job was not requested by $EVENT_NAME but reported '$result'" ;;
  esac
done <<RESULTS_EOF
$(echo "$RESULTS" | jq -r 'to_entries | .[] | "\(.key)=\(.value.result)"')
RESULTS_EOF

# The inverse: a job named here that has left `needs` would otherwise go unchecked.
for job in $GATED_JOBS; do
  echo "$RESULTS" | jq -e --arg job "$job" 'has($job)' >/dev/null \
    || fail "$job is expected by this gate but is missing from its needs list"
done

# A matrix reports one rolled-up result, and that rollup cannot see a leg that never
# started: five successes and one skipped leg roll up to `success`. No matrix here
# carries a per-leg `if:`, so a leg can only be skipped when its whole job is, which
# the expectation table above already catches. What that table cannot catch is a
# matrix that produced FEWER legs than the eight a dispatch is run to read, so count
# them by name.
if [ "$windows" = requested ]; then
  shards=8
  # `filter=latest` (the default) is the latest execution of each job in the run,
  # which is what a human reading the run sees. Asking for one ATTEMPT instead would
  # fail every partial re-run: "Re-run failed jobs" puts only the repaired shard in
  # the new attempt, so the five that already passed would read as missing.
  legs="$(gh api --paginate \
    "repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}/jobs?filter=latest&per_page=100" \
    --jq '.jobs[] | select(.name | test("^windows [0-9]+/[0-9]+$")) | "\(.name)=\(.conclusion)"' \
    | LC_ALL=C sort -u)"
  printf 'windows legs:\n%s\n' "$legs"
  shard=1
  while [ "$shard" -le "$shards" ]; do
    printf '%s\n' "$legs" | grep -Fqx "windows ${shard}/${shards}=success" \
      || fail "windows ${shard}/${shards} did not report success"
    shard=$(( shard + 1 ))
  done
  found="$(printf '%s\n' "$legs" | grep -c . || true)"
  [ "$found" -eq "$shards" ] \
    || fail "expected ${shards} windows shard results, found ${found}"
fi

if [ -n "$bad" ]; then
  printf '%s' "$bad" | sed -e 's/^ *//' -e '/^$/d' -e 's/^/::error::/'
  exit 1
fi
echo "Every job requested by ${EVENT_NAME} succeeded; every job it did not request was skipped."
