#!/usr/bin/env bash
set -euo pipefail

readonly SHARD_SPEC="${1:-}"
readonly BATCH_SIZE="${BUN_TEST_BATCH_SIZE:-12}"
readonly BATCH_TIMEOUT_SECONDS="${BUN_TEST_BATCH_TIMEOUT_SECONDS:-120}"
readonly BATCH_KILL_GRACE_SECONDS="${BUN_TEST_BATCH_KILL_GRACE_SECONDS:-15}"
# The time this shard may use, from its job limit in ci.yml. 0 means no limit, as in local use.
readonly SHARD_LIMIT_SECONDS="${BUN_TEST_SHARD_LIMIT_SECONDS:-0}"
readonly MAX_REPEATED_BATCHES=3
readonly CR=$'\r'
readonly TEST_FILE_SCOPE="${BUN_TEST_FILE_SCOPE:-general}"
readonly TEST_PARALLEL="${BUN_TEST_PARALLEL:-}"
readonly PARALLEL_ARG="${TEST_PARALLEL:+--parallel=$TEST_PARALLEL}"
# Runtime under test. Defaults to whatever `bun` PATH resolves to; the Bun 1.4
# qualification lane sets OPENCODEX_BUN_PATH so the batches actually execute on
# the candidate binary. Without this the lane would export an override, run the
# bundled stable runtime anyway, and report a qualification it never performed.
readonly BUN_BIN="${OPENCODEX_BUN_PATH:-bun}"

# One definition of the crash classifier, shared with the Windows and macOS legs in ci.yml.
# shellcheck source=scripts/ci/bun-crash-signatures.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/bun-crash-signatures.sh"

usage() {
  echo "usage: $0 <shard/total>" >&2
  exit 64
}

if [[ ! "$SHARD_SPEC" =~ ^([1-9][0-9]*)/([1-9][0-9]*)$ ]]; then
  usage
fi

readonly SHARD_INDEX="${BASH_REMATCH[1]}"
readonly SHARD_COUNT="${BASH_REMATCH[2]}"

if (( SHARD_INDEX > SHARD_COUNT )); then
  usage
fi
if [[ ! "$BATCH_SIZE" =~ ^[1-9][0-9]*$ ]]; then
  echo "BUN_TEST_BATCH_SIZE must be a positive integer, got: $BATCH_SIZE" >&2
  exit 64
fi
if [[ ! "$BATCH_TIMEOUT_SECONDS" =~ ^[1-9][0-9]*$ ]]; then
  echo "BUN_TEST_BATCH_TIMEOUT_SECONDS must be a positive integer, got: $BATCH_TIMEOUT_SECONDS" >&2
  exit 64
fi
if [[ ! "$BATCH_KILL_GRACE_SECONDS" =~ ^[1-9][0-9]*$ ]]; then
  echo "BUN_TEST_BATCH_KILL_GRACE_SECONDS must be a positive integer, got: $BATCH_KILL_GRACE_SECONDS" >&2
  exit 64
fi
if [[ ! "$SHARD_LIMIT_SECONDS" =~ ^(0|[1-9][0-9]*)$ ]]; then
  echo "BUN_TEST_SHARD_LIMIT_SECONDS must be 0 or a positive integer, got: $SHARD_LIMIT_SECONDS" >&2
  exit 64
fi
if [[ "$TEST_FILE_SCOPE" != "general" && "$TEST_FILE_SCOPE" != "all" && "$TEST_FILE_SCOPE" != "windows" ]]; then
  echo "BUN_TEST_FILE_SCOPE must be general, all or windows, got: $TEST_FILE_SCOPE" >&2
  exit 64
fi
if [[ -n "$TEST_PARALLEL" && ! "$TEST_PARALLEL" =~ ^[1-9][0-9]*$ ]]; then
  echo "BUN_TEST_PARALLEL must be a positive integer" >&2
  exit 64
fi

# Every batch runs under a process deadline. GNU timeout provides it on Linux and in Git for
# Windows; the probe runs the exact option shape used below, so a BSD or busybox `timeout` that
# rejects it falls through to the portable deadline instead of failing each batch.
if command -v timeout >/dev/null 2>&1 && timeout --signal=TERM --kill-after=1s 1s true >/dev/null 2>&1; then
  BATCH_DEADLINE=gnu
elif command -v perl >/dev/null 2>&1; then
  BATCH_DEADLINE=portable
  echo "::notice::GNU timeout is unavailable; each batch uses the portable process-group deadline."
else
  echo "GNU timeout, or perl for the portable fallback, is required to bound Bun test batches." >&2
  exit 69
fi
readonly BATCH_DEADLINE

# Stand-in for `timeout --signal=TERM --kill-after=GRACE SECONDS cmd...` where GNU timeout is
# unavailable (macOS ships none). It keeps the contract the disposition below reads: the command
# leads its own process group, the whole group gets TERM at the deadline and KILL after the grace
# period, and a timed-out run reports 124 -- or 137 when the command itself needed KILL, which is
# what GNU timeout reports because it signals its own group. Unlike GNU it also KILLs group members
# still alive after the command exits on TERM, so a hung batch cannot leave children behind.
run_with_batch_deadline() {
  local seconds="$1"
  local grace="$2"
  shift 2
  local marker child watchdog status=0

  marker="$(mktemp -t ocx-bun-test-deadline.XXXXXX)"
  perl -e 'setpgrp(0, 0) or die "setpgrp: $!\n"; exec { $ARGV[0] } @ARGV or die "exec $ARGV[0]: $!\n";' -- "$@" &
  child=$!

  # Output goes to /dev/null so the watchdog never holds the caller's tee pipe open.
  (
    nap=""
    trap '[[ -z "$nap" ]] || kill "$nap" 2>/dev/null; exit 0' TERM
    sleep "$seconds" & nap=$!
    wait "$nap" || exit 0
    nap=""
    kill -0 -- "-$child" 2>/dev/null || exit 0
    echo timeout > "$marker"
    kill -TERM -- "-$child" 2>/dev/null || true
    kill -CONT -- "-$child" 2>/dev/null || true
    waited=0
    while (( waited < grace )) && kill -0 -- "-$child" 2>/dev/null; do
      sleep 1
      waited=$(( waited + 1 ))
    done
    kill -KILL -- "-$child" 2>/dev/null || true
  ) >/dev/null 2>&1 &
  watchdog=$!

  trap 'kill -TERM -- "-$child" 2>/dev/null || true' INT TERM HUP
  # A trapped signal interrupts wait with a status above 128 while the command still runs (or is
  # an unreaped zombie, which kill -0 still sees); wait again for its real status.
  while :; do
    wait "$child" && status=0 || status=$?
    kill -0 "$child" 2>/dev/null || break
  done
  trap - INT TERM HUP

  if [[ -s "$marker" ]]; then
    wait "$watchdog" 2>/dev/null || true
    if (( status == 137 )); then status=137; else status=124; fi
  else
    kill -TERM "$watchdog" 2>/dev/null || true
    wait "$watchdog" 2>/dev/null || true
  fi
  rm -f -- "$marker"
  return "$status"
}

is_general_test_file() {
  local path="$1"

  if [[ "$TEST_FILE_SCOPE" == "general" ]]; then
    case "$path" in
      # On Linux the `gates` job of ci.yml runs these, each family in its own Bun process. The Windows
      # and macOS legs have no such steps, so their scopes keep these files.
      # Match by basename at any depth so the exclusion survives the tests/ domain layout.
      */api-storage-policy*.test.ts|*/api-storage.test.ts|*/api-usage.test.ts)
        return 1
        ;;
      # On Linux the `static` job of ci.yml runs these nine repo-wide `tests/`-scanning guards so the
      # four Linux shards remain mutually independent for test-file edits (enabling per-shard slice
      # reuse on PRs without false hits). macOS (`all`) and Windows (`windows`) keep them.
      tests/test-layout.test.ts|tests/ci-workflows/file-size-ratchet.test.ts|tests/ci-workflows/fixture-dir-uniqueness.test.ts|tests/ci-workflows/ci-windows-test-set.test.ts|tests/ci-workflows/ci-affected-tests.test.ts|tests/ci-workflows/cold-spawn-warmup.test.ts|tests/ci-workflows/test-home-guard.test.ts|tests/ci-workflows/repo-hygiene.test.ts|tests/ci-workflows/structure-ssot.test.ts)
        return 1
        ;;
    esac
  fi

  case "$path" in
    *.test.js|*.test.jsx|*.test.ts|*.test.tsx|*_test.js|*_test.jsx|*_test.ts|*_test.tsx|*.spec.js|*.spec.jsx|*.spec.ts|*.spec.tsx|*_spec.js|*_spec.jsx|*_spec.ts|*_spec.tsx)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

LAST_FAILURE_KIND=""
LAST_FAILED_FILES=()
# Set for every run after the first pass: the seconds left before the job limit. 0 means no extra limit.
REMAINING_SECONDS=0

# False when no time is left before the job limit. Without a limit there is always time.
take_remaining_time() {
  (( SHARD_LIMIT_SECONDS > 0 )) || return 0
  REMAINING_SECONDS=$(( SHARD_LIMIT_SECONDS - SECONDS ))
  (( REMAINING_SECONDS > 0 ))
}

# Name the files that failed in the batch that just ran, or leave LAST_FAILED_FILES empty when
# Bun's report does not account for the whole batch. Only status 1 is an ordinary failure.
name_failed_files() {
  local status="$1"
  local report="$2"
  shift 2
  local names file

  LAST_FAILED_FILES=()
  (( status == 1 )) || return 0
  names="$("$BUN_BIN" "$batch_script_dir/batch-failures.ts" "$report" "$@")" || return 0
  while IFS= read -r file; do
    file="${file%"$CR"}"
    [[ -z "$file" ]] || LAST_FAILED_FILES+=("$file")
  done < <(printf '%s\n' "$names")
}

run_test_once() {
  local batch_number="$1"
  local phase="$2"
  shift 2
  local -a files=("$@")
  local log_file
  local report_file
  local report_path
  local status
  local label="shard ${SHARD_SPEC} batch ${batch_number}/${TOTAL_BATCHES}"
  local timeout_seconds="$BATCH_TIMEOUT_SECONDS"
  local index

  # An isolated file's override can extend the batch default, including a platform's longer default.
  if (( ${#files[@]} == 1 )); then
    for ((index = 0; index < ${#SERIAL_FILES[@]}; index += 1)); do
      if [[ "${files[0]}" == "tests/${SERIAL_FILES[$index]}" ]]; then
        if (( SERIAL_TIMEOUT_SECONDS[index] > timeout_seconds )); then
          timeout_seconds="${SERIAL_TIMEOUT_SECONDS[$index]}"
        fi
        break
      fi
    done
  fi

  if (( REMAINING_SECONDS > 0 && REMAINING_SECONDS < timeout_seconds )); then
    timeout_seconds="$REMAINING_SECONDS"
  fi

  if [[ -n "$phase" ]]; then
    label+=" ${phase}"
  fi

  log_file="$(mktemp -t ocx-bun-test-batch.XXXXXX)"
  report_file="$(mktemp -t ocx-bun-test-report.XXXXXX)"
  report_path="$report_file"
  # Bun for Windows needs a Windows path, and Git Bash does not translate every flag value.
  if command -v cygpath >/dev/null 2>&1; then
    report_path="$(cygpath -m "$report_file")"
  fi

  # test-durations.ts reads this line. A file's time cannot be read from the log of a parallel batch.
  echo "::group::${label} (${#files[@]} files${TEST_PARALLEL:+, ${TEST_PARALLEL} workers})"
  printf '  %s\n' "${files[@]}"

  set +e
  if [[ "$BATCH_DEADLINE" == "gnu" ]]; then
    timeout --signal=TERM --kill-after="${BATCH_KILL_GRACE_SECONDS}s" \
      "${timeout_seconds}s" \
      "$BUN_BIN" test --isolate ${PARALLEL_ARG:+"$PARALLEL_ARG"} --reporter=junit "--reporter-outfile=$report_path" --timeout 60000 "${files[@]}" 2>&1 | tee "$log_file"
  else
    run_with_batch_deadline "$timeout_seconds" "$BATCH_KILL_GRACE_SECONDS" \
      "$BUN_BIN" test --isolate ${PARALLEL_ARG:+"$PARALLEL_ARG"} --reporter=junit "--reporter-outfile=$report_path" --timeout 60000 "${files[@]}" 2>&1 | tee "$log_file"
  fi
  status="${PIPESTATUS[0]}"
  set -e

  echo "::endgroup::"

  if (( status == 0 )); then
    LAST_FAILURE_KIND=""
    rm -f -- "$log_file" "$report_file"
    return 0
  fi

  if (( status == 124 )); then
    LAST_FAILURE_KIND="timeout"
    echo "::warning::Bun test process timed out after ${timeout_seconds}s in ${label}."
    rm -f -- "$log_file" "$report_file"
    return "$status"
  fi

  if is_bun_runtime_crash "$status" "$log_file"; then
    LAST_FAILURE_KIND="runtime"
    echo "::warning::Bun runtime crash in ${label} (exit ${status})."
    rm -f -- "$log_file" "$report_file"
    return "$status"
  fi

  LAST_FAILURE_KIND="test"
  name_failed_files "$status" "$report_path" "${files[@]}"
  echo "::warning::Test failure in ${label} (exit ${status}): ${LAST_FAILED_FILES[*]-files not named completely}"
  rm -f -- "$log_file" "$report_file"
  return "$status"
}

# Attribution, never disposition.
#
# This runs only after the shard has already failed, and nothing it prints can change that.
# One file per process removes precisely the conditions that produce a batch failure of this
# class -- batch concurrency, shared process state, resource pressure -- so a clean sweep was
# always going to be clean and was always going to report nothing. Reading that as a recovery
# is how twelve to fourteen Linux segfaults per run were reported green from 2026-09-08.
#
# It is kept because the half that IS informative survives: a human reading the log learns
# whether any single file reproduces the failure alone. The function returns success in every
# case on purpose; its caller has already decided to fail.
attribute_batch_file_by_file() {
  local batch_number="$1"
  local batch_failure_kind="$2"
  shift 2
  local -a files=("$@")
  local file
  local file_index=0
  local reproduced=""

  echo "::warning::Shard ${SHARD_SPEC} batch ${batch_number} hit a ${batch_failure_kind} and has already failed this shard; rerunning its ${#files[@]} files one at a time for attribution only."

  for file in "${files[@]}"; do
    if ! take_remaining_time; then
      echo "::error::Shard ${SHARD_SPEC} batch ${batch_number}: no time is left to run its files alone (${file_index} of ${#files[@]} done)${reproduced:+; reproduced: ${reproduced% }}."
      return 0
    fi
    ((file_index += 1))
    if run_test_once "$batch_number" "attribution ${file_index}/${#files[@]}" "$file"; then
      continue
    fi

    echo "::error::Attribution: ${file} reproduces alone (${LAST_FAILURE_KIND})."
    reproduced+="${file} (${LAST_FAILURE_KIND}) "
  done

  if [[ -n "$reproduced" ]]; then
    echo "::error::Shard ${SHARD_SPEC} batch ${batch_number}: file(s) that reproduce alone: ${reproduced% }"
  else
    echo "::error::Shard ${SHARD_SPEC} batch ${batch_number}: every file passed alone, so the ${batch_failure_kind} lives in multi-file process state, not in any single test."
  fi
}

serial_manifest="$("$BUN_BIN" -e 'import { serialFullSuiteBatchManifest } from "./scripts/test.ts"; console.log(serialFullSuiteBatchManifest());')"
[[ -n "$serial_manifest" ]] || { echo 'Empty isolated test manifest' >&2; exit 1; }
SERIAL_FILES=()
SERIAL_TIMEOUT_SECONDS=()
while IFS= read -r row; do
  row="${row%"$CR"}"
  file="${row%%$'\t'*}"
  serial_timeout=0
  if [[ "$row" != "$file" ]]; then
    serial_timeout="${row#*$'\t'}"
    [[ "$serial_timeout" =~ ^[1-9][0-9]*$ ]] || { echo 'Invalid isolated test deadline' >&2; exit 1; }
  fi
  if [[ ! "$file" =~ ^[[:alnum:]_./-]+$ || "$file" == /* || "/$file/" == *"/../"* || "/$file/" == *"/./"* || ! -f "tests/$file" ]]; then
    echo 'Invalid or missing isolated test path' >&2; exit 1
  fi
  for ((entry_index = 0; entry_index < ${#SERIAL_FILES[@]}; entry_index += 1)); do
    [[ "${SERIAL_FILES[$entry_index]}" != "$file" ]] || { echo 'Duplicate isolated test path' >&2; exit 1; }
  done
  SERIAL_FILES+=("$file")
  SERIAL_TIMEOUT_SECONDS+=("$serial_timeout")
done < <(printf '%s\n' "$serial_manifest")

is_serial_test_file() {
  local entry
  # Dedicated worker-heavy families remain isolated when an unsharded platform
  # control selects all files rather than delegating them to Linux-only jobs.
  case "$1" in
    */api-storage-policy*.test.ts|*/api-storage.test.ts|*/api-usage.test.ts) return 0 ;;
  esac
  for entry in "${SERIAL_FILES[@]}"; do
    [[ "$1" != "tests/$entry" ]] || return 0
  done
  return 1
}

ALL_TEST_FILES=()
while IFS= read -r -d '' path; do
  ALL_TEST_FILES+=("$path")
done < <(
  find tests -type f -print0 \
    | LC_ALL=C sort -z
)

# Shard ownership by recorded duration.
#
# Sorted round-robin split the suite evenly by COUNT, while file durations differ by three orders
# of magnitude: one Linux shard carried 394 s of tests and another 248 s (run 35816902207). Each
# file now weighs the milliseconds recorded for it in scripts/ci/test-durations.tsv, and the
# heaviest file goes first to the least-loaded shard, lowest index on a tie. A file the table does
# not know weighs the table's median, so with no usable table every file weighs the same and the
# result is exactly the old sorted round-robin. Every shard computes the whole assignment and
# refuses to run unless it covers every general file exactly once, because a shard that silently
# drops files is the one failure here that stays green. Each shard still runs its files in sorted
# order. Refresh the table with scripts/ci/test-durations.ts from hosted job logs.
batch_script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Windows runners weigh files with their own table. Per-file cost there is not a constant multiple of
# Linux or macOS cost (process start and filesystem work dominate different files), and one shared
# table balanced either Linux and macOS or Windows, never all three (#6982).
default_durations_file="$batch_script_dir/test-durations.tsv"
if [[ "${RUNNER_OS:-}" == "Windows" && -f "$batch_script_dir/test-durations.windows.tsv" ]]; then
  default_durations_file="$batch_script_dir/test-durations.windows.tsv"
fi
readonly DURATIONS_FILE="${BUN_TEST_DURATIONS_FILE:-$default_durations_file}"
durations_source="/dev/null"
if [[ -f "$DURATIONS_FILE" ]]; then
  durations_source="$DURATIONS_FILE"
fi

GENERAL_FILES=()
for path in "${ALL_TEST_FILES[@]}"; do
  if is_general_test_file "$path"; then
    GENERAL_FILES+=("$path")
  fi
done
if [[ "$TEST_FILE_SCOPE" == "windows" ]]; then
  # A failed or empty selection must stop the shard. It never means that nothing is left to test.
  # Avoid `<<<` here-strings: Git Bash 5.2 (MSYS2) deadlocks on its 64 KiB pipe buffer in the
  # 65,536..65,663 byte window because the parent shell blocks writing before reading.
  windows_files="$(printf '%s\n' "${GENERAL_FILES[@]}" | "$BUN_BIN" "$batch_script_dir/windows-test-set.ts")"
  GENERAL_FILES=()
  while IFS= read -r path; do
    path="${path%"$CR"}"
    [[ -z "$path" ]] || GENERAL_FILES+=("$path")
  done < <(printf '%s\n' "$windows_files")
fi
if (( ${#GENERAL_FILES[@]} == 0 )); then
  echo "No tests selected for shard ${SHARD_SPEC}." >&2
  exit 1
fi

# The median of the recorded milliseconds; any constant would do for an empty table.
fallback_ms="$(
  awk -F '\t' '{ sub(/\r$/, "") } !/^#/ && NF == 2 && $1 ~ /^[0-9]+$/ { print $1 }' "$durations_source" \
    | LC_ALL=C sort -n \
    | awk '{ values[NR] = $1 } END { value = (NR > 0 ? values[int((NR + 1) / 2)] : 1000); print (value > 0 ? value : 1) }'
)"
readonly FALLBACK_MS="$fallback_ms"

# One private Bun transpiler cache for every batch in this shard. Left unset, each batch's
# preload creates an empty cache of its own, so the first child a batch spawns re-transpiles
# its whole module graph from nothing (0.67s cold against 0.20s warm for the journal/CLI graph
# on macOS). On Windows runners that cold load is what pushed first spawns to 15-40s and past
# their deadlines. mktemp -d creates a fresh directory only this job can write, which is the
# protected explicit cache createIsolatedTestEnvironment accepts; an operator's value is kept.
if [[ -z "${BUN_RUNTIME_TRANSPILER_CACHE_PATH+x}" ]]; then
  shard_transpiler_cache="$(mktemp -d -t ocx-bun-transpiler-cache.XXXXXX)"
  trap 'rm -rf -- "$shard_transpiler_cache"' EXIT
  export BUN_RUNTIME_TRANSPILER_CACHE_PATH="$shard_transpiler_cache"
fi

assignment_file="$(mktemp -t ocx-bun-test-shards.XXXXXX)"
printf '%s\n' "${GENERAL_FILES[@]}" \
  | awk -F '\t' -v table="$durations_source" -v fallback="$FALLBACK_MS" '
      BEGIN {
        while ((getline line < table) > 0) {
          sub(/\r$/, "", line)
          if (line ~ /^#/ || split(line, field, "\t") != 2 || field[1] !~ /^[0-9]+$/) continue
          weight[field[2]] = (field[1] > 0 ? field[1] : 1)
        }
        close(table)
      }
      { print (($0 in weight) ? weight[$0] : fallback) "\t" $0 }
    ' \
  | LC_ALL=C sort -t $'\t' -k1,1nr -k2,2 \
  | awk -F '\t' -v shards="$SHARD_COUNT" '
      BEGIN { for (shard = 1; shard <= shards; shard += 1) load[shard] = 0 }
      {
        best = 1
        for (shard = 2; shard <= shards; shard += 1) if (load[shard] < load[best]) best = shard
        load[best] += $1
        print best "\t" $1 "\t" $2
      }
    ' > "$assignment_file"
assigned_count="$(awk 'END { print NR }' "$assignment_file")"
if (( assigned_count != ${#GENERAL_FILES[@]} )); then
  rm -f -- "$assignment_file"
  echo "Shard assignment covered ${assigned_count} of ${#GENERAL_FILES[@]} test files; refusing to run a partial suite." >&2
  exit 1
fi

SELECTED_FILES=()
SELECTED_WEIGHTS=()
predicted_ms=0
while IFS=$'\t' read -r owner weight path; do
  if [[ "$owner" == "$SHARD_INDEX" ]]; then
    SELECTED_FILES+=("$path")
    SELECTED_WEIGHTS+=("$weight")
    predicted_ms=$((predicted_ms + weight))
  fi
done < <(LC_ALL=C sort -t $'\t' -k3,3 "$assignment_file")
rm -f -- "$assignment_file"

if (( ${#SELECTED_FILES[@]} == 0 )); then
  echo "No tests selected for shard ${SHARD_SPEC}." >&2
  exit 1
fi

# Keep shard ownership and sorted execution order; split only the process boundary. A batch also
# closes before its predicted duration would pass half the process timeout: balancing by duration
# changes which files share a process, and without this bound one twelve-file batch was predicted
# at 89 of its 120 seconds. A file heavier than the budget still runs, alone.
readonly BATCH_BUDGET_MS=$(( BATCH_TIMEOUT_SECONDS * 1000 / 2 ))
BATCH_STARTS=()
BATCH_LENGTHS=()
pending_start=0
pending_count=0
pending_ms=0
for ((index = 0; index < ${#SELECTED_FILES[@]}; index += 1)); do
  if is_serial_test_file "${SELECTED_FILES[$index]}"; then
    if (( pending_count > 0 )); then
      BATCH_STARTS+=("$pending_start"); BATCH_LENGTHS+=("$pending_count")
      pending_count=0
    fi
    BATCH_STARTS+=("$index"); BATCH_LENGTHS+=(1)
  else
    weight="${SELECTED_WEIGHTS[$index]}"
    if (( pending_count > 0 && pending_ms + weight > BATCH_BUDGET_MS )); then
      BATCH_STARTS+=("$pending_start"); BATCH_LENGTHS+=("$pending_count")
      pending_count=0
    fi
    if (( pending_count == 0 )); then pending_start=$index; pending_ms=0; fi
    pending_count=$((pending_count + 1))
    pending_ms=$((pending_ms + weight))
    if (( pending_count == BATCH_SIZE )); then
      BATCH_STARTS+=("$pending_start"); BATCH_LENGTHS+=("$pending_count")
      pending_count=0
    fi
  fi
done
if (( pending_count > 0 )); then
  BATCH_STARTS+=("$pending_start"); BATCH_LENGTHS+=("$pending_count")
fi
readonly TOTAL_BATCHES=${#BATCH_STARTS[@]}
echo "Shard ${SHARD_SPEC}: ${#SELECTED_FILES[@]} files in ${TOTAL_BATCHES} primary Bun processes (scope ${TEST_FILE_SCOPE}, batch size <= ${BATCH_SIZE}, default timeout ${BATCH_TIMEOUT_SECONDS}s)."
durations_label="no duration table"
[[ "$durations_source" == "/dev/null" ]] || durations_label="${durations_source##*/}"
echo "Predicted shard time from recorded durations (${durations_label}): $((predicted_ms / 1000))s; a file without a record weighs ${FALLBACK_MS}ms and a batch closes before ${BATCH_BUDGET_MS}ms."
echo "A batch that fails an ordinary test is repeated once, whole and in the same order, after the last batch. At most ${MAX_REPEATED_BATCHES} batches are repeated."
echo "A process timeout and a Bun runtime crash each fail this shard on their first occurrence. The batch is then swept one file per process for attribution, and that sweep cannot turn it green."

FAILED_BATCHES=()
FAILED_STATUSES=()
FAILED_SECONDS=()
# One entry per failed batch, its file names separated by newlines.
FAILED_FILES=()

# A process timeout is a batch that never finished, and a Bun panic is process death a user would
# have seen. Running the same files again in a configuration that cannot reproduce either one is
# not evidence that they did not happen. Sweep for attribution, then fail with that status.
fail_on_crash_or_timeout() {
  local batch_number="$1"
  local status="$2"
  shift 2
  local failure_kind="$LAST_FAILURE_KIND"

  # Written before the sweep, so a job that is cancelled during it still names its failures.
  (( REPEATING == 1 )) || summarize_failed_batches
  summarize "- batch ${batch_number} stopped the shard: ${failure_kind} (exit ${status})"
  echo "::error::Shard ${SHARD_SPEC} batch ${batch_number} ${failure_kind} failure (exit ${status}). This shard has failed; the sweep below only attributes it."
  attribute_batch_file_by_file "$batch_number" "$failure_kind" "$@"
  exit "$status"
}

summarize() {
  printf '%s\n' "$1"
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    printf '%s\n' "$1" >> "$GITHUB_STEP_SUMMARY"
  fi
}

REPEATING=0
summarize_failed_batches() {
  local index names
  summarize "**Shard ${SHARD_SPEC}: ${#FAILED_BATCHES[@]} of ${TOTAL_BATCHES} batches failed**"
  for ((index = 0; index < ${#FAILED_BATCHES[@]}; index += 1)); do
    names="${FAILED_FILES[$index]//$'\n'/, }"
    summarize "- batch $(( FAILED_BATCHES[index] + 1 )): ${names:-files not named completely}"
  done
}

for ((batch_index = 0; batch_index < TOTAL_BATCHES; batch_index += 1)); do
  start=${BATCH_STARTS[$batch_index]}
  length=${BATCH_LENGTHS[$batch_index]}
  batch=("${SELECTED_FILES[@]:start:length}")
  batch_number=$(( batch_index + 1 ))
  batch_started=$SECONDS

  if run_test_once "$batch_number" "" "${batch[@]}"; then
    continue
  else
    status=$?
  fi

  if [[ "$LAST_FAILURE_KIND" != "test" ]]; then
    fail_on_crash_or_timeout "$batch_number" "$status" "${batch[@]}"
  fi
  FAILED_BATCHES+=("$batch_index")
  FAILED_STATUSES+=("$status")
  FAILED_SECONDS+=("$(( SECONDS - batch_started ))")
  FAILED_FILES+=("$(IFS=$'\n'; printf '%s' "${LAST_FAILED_FILES[*]-}")")
done

if (( ${#FAILED_BATCHES[@]} == 0 )); then
  exit 0
fi

# Written before anything is repeated, so a job that is cancelled later still names its failures.
summarize_failed_batches
REPEATING=1

if (( ${#FAILED_BATCHES[@]} > MAX_REPEATED_BATCHES )); then
  echo "::error::Shard ${SHARD_SPEC}: more than ${MAX_REPEATED_BATCHES} batches failed, so none is repeated."
  exit "${FAILED_STATUSES[0]}"
fi

# Repeat the whole batch, not the failing file. A file that breaks because of what an earlier file
# left behind passes alone every time, and a green result would hide that defect.
final_status=0
for ((index = 0; index < ${#FAILED_BATCHES[@]}; index += 1)); do
  batch_index=${FAILED_BATCHES[$index]}
  batch=("${SELECTED_FILES[@]:${BATCH_STARTS[$batch_index]}:${BATCH_LENGTHS[$batch_index]}}")
  batch_number=$(( batch_index + 1 ))
  first_status=${FAILED_STATUSES[$index]}

  if [[ -z "${FAILED_FILES[$index]}" ]]; then
    echo "::error::Shard ${SHARD_SPEC} batch ${batch_number}: Bun's report does not account for every file, so the batch is not repeated."
    (( final_status != 0 )) || final_status="$first_status"
    continue
  fi
  if ! take_remaining_time || (( REMAINING_SECONDS > 0 && 3 * FAILED_SECONDS[index] >= REMAINING_SECONDS )); then
    echo "::error::Shard ${SHARD_SPEC} batch ${batch_number}: ${SECONDS}s of ${SHARD_LIMIT_SECONDS}s are used, so there is no time to repeat it."
    (( final_status != 0 )) || final_status="$first_status"
    continue
  fi

  if run_test_once "$batch_number" "repeat" "${batch[@]}"; then
    while IFS= read -r file; do
      file="${file%"$CR"}"
      if [[ -z "$file" ]]; then
        continue
      fi
      echo "::warning title=Flaky test::${file} failed once and passed when shard ${SHARD_SPEC} batch ${batch_number} was repeated."
      summarize "- flaky: \`${file}\` passed when batch ${batch_number} was repeated"
    done < <(printf '%s\n' "${FAILED_FILES[$index]}")
    continue
  else
    status=$?
  fi
  if [[ "$LAST_FAILURE_KIND" != "test" ]]; then
    fail_on_crash_or_timeout "$batch_number" "$status" "${batch[@]}"
  fi
  (( final_status != 0 )) || final_status="$first_status"
  echo "::error::Shard ${SHARD_SPEC} batch ${batch_number} failed again when it was repeated."
  # Tell the reader whether the failure needs its neighbours. This cannot change the exit status.
  for file in ${LAST_FAILED_FILES[@]+"${LAST_FAILED_FILES[@]}"}; do
    take_remaining_time || break
    if run_test_once "$batch_number" "diagnosis" "$file"; then
      summarize "- \`${file}\` fails only together with other files of batch ${batch_number}"
    else
      summarize "- \`${file}\` also fails alone"
    fi
  done
done
exit "$final_status"
