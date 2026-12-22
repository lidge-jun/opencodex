# wp2: the default pull request lane

## Behavior

The `test changed` job runs the tests closest to the change. The time of a test is its row in `scripts/ci/test-durations.tsv`, or the table's median. One total counts everything that was selected.

1. The ratchet tests, `tests/test-layout*.test.ts` and every test file the pull request changed always run. They count toward the total and are never dropped.
2. Tests at distance 1 are added by recorded duration, then path, while the total stays at or below 1,200 seconds.
3. More distant tests are added by distance, then duration, then path, while the total stays at or below 600 seconds. When step 2 already passed 600, this step adds nothing.

600 recorded test-seconds are about four minutes with four workers.

Distance 1 means that a test imports a changed module directly. A changed file that no module imports, such as Rust, JSON or Markdown, reaches the tests that name its last two path segments, a folder that holds it, or its file name when that is distinctive. An imported file also reaches the tests that name its last two path segments, because some tests read source as text. All of these count as distance 1. Comment lines do not count. The layout maps and the file-size baseline reach only their guards, which always run: a shared helper names `tests/fixtures`, and through it every new test file would have reached 630 modules. Bun's own selection never finds these. #10012 broke four such tests without a red check.

The job summary shows how many files ran and how many were deferred, for each distance, and says that a deferred test runs in the next batch on `dev`. The log lists every name. A test that no rule reaches is not listed, as today.

Imports are read with Bun's transpiler after a `#!` line is removed. If a file still cannot be parsed, every quoted relative path after `from`, `import` or `require` counts as an import. On the 8,370 files of 2026-12-22 that text match finds everything the transpiler finds. A test repeats this comparison over the repository, so a new kind of import that the fallback misses fails the build. A failed diff fails the job.

## Files

NEW `scripts/ci/affected-tests.ts` with `buildReverseGraph`, `planAffectedTests` and a command that prints the selected files, one per line, and writes the summary. Types: `{ path, distance, reason, ms }` for a candidate and `{ selected, deferred, totalMs }` for a plan. It leaves out `api-storage-policy*.test.ts`, `api-storage.test.ts` and `api-usage.test.ts`, which keep their own jobs and need a process of their own.

MODIFY `scripts/ci/run-changed-tests.sh`: call the planner, then `bun scripts/test.ts --timeout 60000 <files>`. Remove the `--changed` call, its "nothing selected" special case and the separate ratchet call. Local `bun run test:changed` is unchanged.

MODIFY `scripts/ci/select-test-lane.sh`: `tests/fixtures/test-layout-expected[^/]*\.json` and `tests/fixtures/file-size-baseline.json` no longer select the full lane, because their readers always run. Everything else in the list stays, including all of `.github/scripts/` and the workflows.

MODIFY `.github/workflows/ci.yml`: `timeout-minutes` of `test-changed` becomes 20.

Dropped during implementation: running the GUI tests only when they can change. `gates` takes five minutes and runs beside `test changed`, so the pull request would not finish sooner, and three of four recent pull requests reach the GUI through some import.

NEW `tests/ci-workflows/ci-affected-tests.test.ts`: distance order, both limits, a changed test larger than the budget, the excluded families, a renamed file, a deleted file, a Rust file named by a test, an unreadable import, stable output, and the real repository graph with #10012's files, which must select `tests/clients/desktop-exit-ownership.test.ts`.

MODIFY `tests/ci-workflows/ci-test-lane.test.ts` for the narrower path list. A layout fixture together with another fixture, or with a harness file, stays full.

## Verifier

`bun test --isolate tests/ci-workflows/ci-affected-tests.test.ts tests/ci-workflows/ci-test-lane.test.ts`, and a replay of the planner over the recorded pull requests in 001.
