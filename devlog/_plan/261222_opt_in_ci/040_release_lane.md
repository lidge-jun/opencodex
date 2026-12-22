# wp4: the release lane

## Behavior

`lane=all` stays the lane a release needs. Its Windows part shrinks to the tests whose result can differ on Windows. A new `lane=windows-full` runs the complete Windows suite. It is visible on `dev` like any other run and never counts as release evidence.

This lowers what blocks a release. The owner approved it on 2026-12-22 after being told that a Windows-only defect outside the set may be found after a release.

A test belongs to the Windows set when any of these is true. Comments and `skipIf(... "win32")` conditions do not count.

- It is under `tests/windows`, `tests/update`, `tests/service`, `tests/tray` or `tests/clients`.
- It names `win32`, `icacls`, `powershell`, `pwsh`, `schtasks`, `taskkill`, `cmd.exe` or `LOCALAPPDATA`.
- It uses the ACL helpers or waits for their background work.
- It compares real paths.

Today that is 1,015 of 3,722 files and 102 of 280 recorded minutes. The check against 90 older runs is in 001.

## Why the set is derived and not a committed list

A reviewer and the architect asked for a committed list. It would need an edit for every new Windows test, it would conflict between branches, and its hash would need a new evidence entry each time. Instead:

- The rules live in one script, and the evidence policy pins its hash. Changing a rule needs a reviewed policy entry.
- A test can then leave the set only through a change to that test file. A step in `gates`, which runs in the fast and in the full lane, compares the set before and after and lists each file that left it, was renamed or was deleted. This is a warning for the reviewer and does not block a merge. A shrink that nobody reads is possible, down to the floor below.
- A test fails when the set falls below 950 files or loses a file of the five directories.

## Files

NEW `scripts/ci/windows-test-set.ts` with `isWindowsSensitive(path, source)` and a command that prints the list.

The step in `gates` calls `windows-test-set.ts --left <base>`. A failed comparison fails the job.

MODIFY `scripts/ci/run-bun-test-batches.sh`: `BUN_TEST_FILE_SCOPE=windows` keeps only the listed files before shards are assigned. An empty list or a failed command stops the shard.

MODIFY `.github/workflows/ci.yml`: `platform-windows` uses six shards and the new scope. `windows-full` is a new job with the 14 shards that exist today and runs only for its own lane. The aggregate, its count of Windows results and the lane list follow.

MODIFY `.github/scripts/release-evidence-policy.json`: one new `ci` entry with `windowsShards: 6` and the hashes of every pinned file, plus `scripts/ci/batch-failures.ts`, `scripts/ci/affected-tests.ts` and `scripts/ci/windows-test-set.ts`. No older entry changes, so published versions still verify against their own workflow and shard count.

MODIFY `.github/scripts/release-evidence.test.cjs`: line 311 expects the newest entry to have 14 shards and becomes 6. The 11- and 14-shard cases stay. A run with six Windows jobs passes the new entry and fails the previous one, and the reverse.

MODIFY `tests/ci-workflows/ci-workflows.test.ts` and `ci-review-lanes.test.ts`, which pin the shard count and the lanes.

NEW `tests/ci-workflows/ci-windows-test-set.test.ts`: each rule, a `skipIf` that must not count, the four Windows-specific failures of this release, the floor and the five directories.

## Verifier

`bun test --isolate tests/ci-workflows/ci-windows-test-set.test.ts tests/ci-workflows/ci-shard-balance.test.ts tests/ci-workflows/ci-review-lanes.test.ts tests/ci-workflows/ci-workflows.test.ts`, `node --test .github/scripts/release-evidence.test.cjs` and `node .github/scripts/release-evidence.cjs policy-check`.
