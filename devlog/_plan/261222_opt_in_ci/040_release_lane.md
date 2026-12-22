# wp4: the release lane

## Behavior

`lane=all` stays the lane a release needs. Its Windows part shrinks from every test to the tests whose result can differ on Windows, plus core paths. A new manual workflow, `windows-full.yml`, runs the complete Windows suite on `dev`. It has its own check names, it is not part of `ci.yml`, and the release evidence never reads it. A red result there is a bug to file and fix, not a stopped release.

This lowers what blocks a release. The owner approved it on 2026-12-22 after being told that a Windows-only defect outside the set may be found after a release.

A test belongs to the Windows set when any of these is true. Comments do not count. A `skipIf`, `todoIf` or `runIf` condition that keeps a test off Windows does not count either. One that selects Windows does, and such a file still belongs to the set when another rule matches.

- It is under `tests/windows`, `tests/update`, `tests/service`, `tests/tray` or `tests/clients`.
- It names `win32`, `icacls`, `powershell`, `pwsh`, `schtasks`, `taskkill`, `cmd.exe` or `LOCALAPPDATA`.
- It uses the ACL helpers or waits for their background work.
- It names `realpath` in any spelling, because Windows spells one path in several ways.
- Core paths: it is under `tests/config` or `tests/e2e-style`, or its file name contains `e2e`, `endpoint`, `inbound`, `startup`, `shutdown`, `restart` or `lifecycle`. These start the real server and send whole requests through each API, or write the user's settings.

That is about 1,200 of 3,726 files and 130 of 280 recorded minutes. Of the 58 files that failed on Windows in 90 older runs, the set holds 50. The first version of this plan had no core paths and held 43. Three of the eight others also failed on Linux or macOS in the same run. The remaining five failed only on Windows; most took 15 seconds or longer, which is the pattern of a slow runner or a blocked cleanup. Whether one of them was a product defect was not checked.

## Why the set is derived and not a committed list

A reviewer and the architect asked for a committed list. It would need an edit for every new Windows test, it would conflict between branches, and its hash would need a new evidence entry each time. Instead:

- The rules live in one script, and the evidence policy pins its hash. Changing a rule needs a reviewed policy entry.
- A test can then leave the set only through a change to that test file. A step in `gates`, which runs in the fast and in the full lane, compares the set before and after and lists each file that left it, was renamed or was deleted. This is a warning for the reviewer and does not block a merge. A shrink that nobody reads is possible, down to the floor below.
- A test fails when the set falls below 1,100 files or loses a file of the listed directories.

## Files

NEW `scripts/ci/windows-test-set.ts` with `isWindowsSensitive(path, source)`. It reads test paths from standard input and prints the ones in the set. `--left <base>` prints what left the set since a commit, as warnings. A failed git command fails the step.

MODIFY `scripts/ci/run-bun-test-batches.sh`: `BUN_TEST_FILE_SCOPE=windows` keeps only the listed files before shards are assigned. An empty list or a failed command stops the shard.

MODIFY `.github/workflows/ci.yml`: `platform-windows` uses eight shards, the new scope and a 45-minute limit. The aggregate expects eight results. `gates` gets the comparison step on pull requests.

NEW `.github/workflows/windows-full.yml`: manual only, refuses any branch but `dev`, `contents: read`, hosted runners, the 14 shards and settings that `ci.yml` has today, one group per run so that nothing cancels it.

MODIFY `.github/scripts/release-evidence-policy.json`: one new `ci` entry with `windowsShards: 8` and the hashes of every pinned file, plus `scripts/ci/batch-failures.ts`, `scripts/ci/affected-tests.ts`, `scripts/ci/pull-request-labels.sh` and `scripts/ci/windows-test-set.ts`. No older entry changes, so published versions still verify against their own workflow and shard count.

MODIFY `.github/scripts/release-evidence.test.cjs`: the newest entry has 8 shards. The 11- and 14-shard cases stay. A run with eight Windows jobs passes the new entry and fails the previous one, and the reverse.

MODIFY the tests that pin the shard count, and the lists of workflows that may only start from `dev`.

NEW `tests/ci-workflows/ci-windows-test-set.test.ts`: each rule, a `skipIf` that must not count, the Windows failures of this release, the floor, the directories, `--left`, and the scope in the runner.

## Verifier

`bun test --isolate tests/ci-workflows`, `node --test .github/scripts/release-evidence.test.cjs` and `node .github/scripts/release-evidence.cjs policy-check`.
