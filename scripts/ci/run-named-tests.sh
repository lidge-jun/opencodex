#!/usr/bin/env bash
# Run named test files, one fresh process per file and round. Used by windows-files.yml.
# NAMED_TEST_FILES holds the paths, separated by spaces or line ends, NAMED_TEST_ROUNDS how often each runs.
set -euo pipefail

BUN_BIN="${BUN_TEST_BIN:-bun}"
rounds="${NAMED_TEST_ROUNDS:-1}"
if [[ ! "$rounds" =~ ^[1-9]$ ]]; then
  echo "::error::NAMED_TEST_ROUNDS must be a number from 1 to 9"
  exit 64
fi

read -r -d '' -a files <<<"${NAMED_TEST_FILES:-}" || true
if (( ${#files[@]} == 0 || ${#files[@]} > 20 )); then
  echo "::error::Name between 1 and 20 test files"
  exit 64
fi
for file in "${files[@]}"; do
  # Only paths of test files below tests/ and gui/tests/: no option, glob, absolute path or parent directory.
  if [[ ! "$file" =~ ^(gui/)?tests/[A-Za-z0-9_./-]+\.test\.tsx?$ || "$file" == *..* ]]; then
    echo "::error::Not the path of a test file: a name must look like tests/<area>/<name>.test.ts"
    exit 64
  fi
  if [[ ! -f "$file" ]]; then
    echo "::error::This commit has no $file"
    exit 66
  fi
done

failed=()
for file in "${files[@]}"; do
  for (( round = 1; round <= rounds; round++ )); do
    echo "::group::$file, round $round of $rounds"
    status=0
    # Dashboard tests read files relative to gui/, as in the gates job of ci.yml.
    directory=.
    if [[ "$file" == gui/* ]]; then directory=gui; fi
    (cd "$directory" && "$BUN_BIN" test --isolate --timeout 60000 "./${file#gui/}") || status=$?
    echo "::endgroup::"
    echo "$file, round $round of $rounds: exit $status"
    (( status == 0 )) || failed+=("$file, round $round: exit $status")
  done
done

summary="${GITHUB_STEP_SUMMARY:-/dev/null}"
if (( ${#failed[@]} == 0 )); then
  echo "All ${#files[@]} files passed in every one of $rounds rounds." | tee -a "$summary"
  exit 0
fi
for entry in "${failed[@]}"; do
  echo "::error::$entry"
  echo "- failed: $entry" >> "$summary"
done
exit 1
