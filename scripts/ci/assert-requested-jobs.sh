#!/usr/bin/env bash
# The `ci` job of ci.yml: did every job that this event asked for succeed (or have a cryptographically
# verified PR-scoped slice-reuse witness), and was every other one skipped?
#
# Inputs (environment): RESULTS (toJSON(needs)), EVENT_NAME, LANE, the CHANGES_* and WANT_* outputs of
# the `changes` job, optional REUSE_ALLOWED / REUSE_PLAN / MANIFEST_ARTIFACT_NAME / MANIFEST_SHA256 and
# PR metadata, and GH_TOKEN, GITHUB_REPOSITORY and GITHUB_RUN_ID for matrix shard verification.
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
# On eligible same-repo pull_request runs ONLY, a requested job or shard may report
# `skipped` iff `changes` certified a direct-execution green witness in REUSE_PLAN
# AND `scripts/ci/slice-reuse.mjs verify` independently re-verifies it live via API.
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
elif [ "$EVENT_NAME" = "pull_request" ] && { [ "${WANT_WINDOWS:-false}" = "true" ] || { [ "${WANT_TRAIN:-false}" = "true" ] && [ "${CHANGES_WINDOWS:-false}" = "true" ]; }; }; then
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

reuse_plan_json="${REUSE_PLAN:-}"
if [ -z "$reuse_plan_json" ]; then
  reuse_plan_json="{}"
fi
reuse_count=0
if ! printf '%s' "$reuse_plan_json" | jq -e 'type == "object"' >/dev/null 2>&1; then
  fail "REUSE_PLAN is malformed JSON"
  reuse_plan_json="{}"
else
  reuse_count="$(printf '%s' "$reuse_plan_json" | jq 'length')"
fi

reuse_active=false
if [ "$EVENT_NAME" = "pull_request" ] && [ "${REUSE_ALLOWED:-false}" = "true" ] && [ "${WANT_NO_REUSE:-false}" != "true" ]; then
  reuse_active=true
fi
if [ "$reuse_count" -gt 0 ] && [ "$reuse_active" != "true" ]; then
  fail "REUSE_PLAN contains ${reuse_count} slice(s) when reuse is forbidden (event=${EVENT_NAME}, allowed=${REUSE_ALLOWED:-false}, no_reuse=${WANT_NO_REUSE:-false})"
fi

has_reused_slice() {
  [ "$reuse_active" = "true" ] && printf '%s' "$reuse_plan_json" | jq -e --arg id "$1" 'has($id)' >/dev/null 2>&1
}

all_matrix_shards_reused() {
  local prefix="$1" total="$2" s=1
  [ "$reuse_active" = "true" ] || return 1
  while [ "$s" -le "$total" ]; do
    has_reused_slice "${prefix}:${s}/${total}" || return 1
    s=$(( s + 1 ))
  done
  return 0
}

used_reuse=0
while IFS='=' read -r job result; do
  [ -n "$job" ] || continue
  case "$(expected_for "$job")" in
    undeclared)
      fail "$job has no expectation in this gate; add it here when you add the job" ;;
    requested)
      if [ "$result" = "success" ]; then
        :
      elif [ "$result" = "skipped" ] && [ "$job" != "changes" ] && [ "$job" != "widget" ] && [ "$job" != "netns-parity" ] && [ "$job" != "macos-control" ]; then
        case "$job" in
          test)
            if all_matrix_shards_reused test 4; then
              used_reuse=1
            else
              fail "$job was requested by $EVENT_NAME but reported '$result'"
            fi ;;
          platform-windows)
            if all_matrix_shards_reused platform-windows 8; then
              used_reuse=1
            else
              fail "$job was requested by $EVENT_NAME but reported '$result'"
            fi ;;
          platform-macos)
            if all_matrix_shards_reused platform-macos 4; then
              used_reuse=1
            else
              fail "$job was requested by $EVENT_NAME but reported '$result'"
            fi ;;
          *)
            if has_reused_slice "$job"; then
              used_reuse=1
            else
              fail "$job was requested by $EVENT_NAME but reported '$result'"
            fi ;;
        esac
      else
        fail "$job was requested by $EVENT_NAME but reported '$result'"
      fi ;;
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

# Fail-closed verification of every reused slice witness live against GitHub Actions API.
if [ "$reuse_count" -gt 0 ] || [ "$used_reuse" -eq 1 ]; then
  if [ "$reuse_active" != "true" ]; then
    fail "slice reuse claimed when reuse is disabled"
  elif ! node scripts/ci/slice-reuse.mjs verify --workflow ci.yml; then
    fail "slice-reuse verification failed"
  fi
fi

# Cache this run's live job list once if any matrix shard set needs leg-level verification.
RUN_JOBS_LOADED=0
RUN_JOBS_LINES=""
load_run_jobs() {
  if [ "$RUN_JOBS_LOADED" -eq 0 ]; then
    # `filter=latest` (the default) is the latest execution of each job in the run,
    # which is what a human reading the run sees. Asking for one ATTEMPT instead would
    # fail every partial re-run: "Re-run failed jobs" puts only the repaired shard in
    # the new attempt, so the shards that already passed would read as missing.
    RUN_JOBS_LINES="$(gh api --paginate \
      "repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}/jobs?filter=latest&per_page=100" \
      --jq '.jobs[] | "\(.name)=\(.conclusion)"' \
      | LC_ALL=C sort -u)"
    RUN_JOBS_LOADED=1
  fi
}

verify_matrix_shards() {
  local slice_prefix="$1" job_prefix="$2" total="$3" allow_reuse="$4"
  local legs="" shard=1 fresh_count=0 reused_count=0

  # When every shard was reused and verified, the matrix job skipped with zero live legs.
  if [ "$allow_reuse" = "true" ] && all_matrix_shards_reused "$slice_prefix" "$total"; then
    echo "${job_prefix} shards: all ${total}/${total} verified via slice reuse"
    return 0
  fi

  load_run_jobs
  legs="$(printf '%s\n' "$RUN_JOBS_LINES" | grep -E "^${job_prefix} [0-9]+/[0-9]+=" || true)"
  printf '%s legs:\n%s\n' "$job_prefix" "$legs"

  while [ "$shard" -le "$total" ]; do
    if printf '%s\n' "$legs" | grep -Fqx "${job_prefix} ${shard}/${total}=success"; then
      fresh_count=$(( fresh_count + 1 ))
    elif [ "$allow_reuse" = "true" ] && has_reused_slice "${slice_prefix}:${shard}/${total}"; then
      reused_count=$(( reused_count + 1 ))
    else
      fail "${job_prefix} ${shard}/${total} did not report success"
    fi
    shard=$(( shard + 1 ))
  done

  if [ "$allow_reuse" != "true" ]; then
    local found
    found="$(printf '%s\n' "$legs" | grep -c . || true)"
    [ "$found" -eq "$total" ] \
      || fail "expected ${total} ${job_prefix} shard results, found ${found}"
  else
    [ $(( fresh_count + reused_count )) -eq "$total" ] \
      || fail "expected ${total} ${job_prefix} shard results (${fresh_count} fresh + ${reused_count} reused)"
  fi
}

# A matrix reports one rolled-up result, and that rollup cannot see a leg that never
# started: five successes and one skipped leg roll up to `success`. Always count all
# Windows shards (matching release evidence), and on pull requests also count Linux and
# macOS shards so dynamic reuse-filtered matrices can never drop a leg silently.
# Only inspect live legs when the matrix job itself reported `success` (non-success
# results and unverified skips are already recorded in $bad above).
job_result() {
  echo "$RESULTS" | jq -r --arg job "$1" '.[$job].result // ""'
}
if [ "$windows" = requested ] && [ "$(job_result platform-windows)" = "success" ]; then
  shards=8
  verify_matrix_shards platform-windows windows "$shards" "$reuse_active"
fi
if [ "$EVENT_NAME" = "pull_request" ] && [ "$full_tests" = requested ] && [ "$(job_result test)" = "success" ]; then
  verify_matrix_shards test test 4 "$reuse_active"
fi
if [ "$EVENT_NAME" = "pull_request" ] && [ "$macos" = requested ] && [ "$(job_result platform-macos)" = "success" ]; then
  verify_matrix_shards platform-macos macos 4 "$reuse_active"
fi

if [ -n "$bad" ]; then
  printf '%s' "$bad" | sed -e 's/^ *//' -e '/^$/d' -e 's/^/::error::/'
  exit 1
fi
echo "Every job requested by ${EVENT_NAME} succeeded; every job it did not request was skipped."
