# wp1: the batch runner

## Behavior

A shard runs every batch even when a test fails. After the last batch it repeats each failed batch once, with the same files, order and settings. A crash or a process timeout still fails the shard where it happens and is never retried.

| Situation | Result |
|---|---|
| Every batch passes | exit 0 |
| One to three batches fail and each passes completely when repeated | exit 0, every file that failed the first time is reported as flaky |
| A repeated batch fails again, in the same or another file | exit status of its first failure |
| More than three batches fail | nothing is repeated, red |
| The first failure does not name its files completely | that batch is not repeated, red |
| Too little job time is left for a repeat | not repeated, red, and the log says why |
| Crash or timeout, in a batch or in its repeat | red at once, with the existing attribution sweep for a batch |

The repeat uses the whole batch on purpose. A file that fails because of something an earlier file left behind passes alone every time, so a retry of that file alone would hide a real defect. The same batch fails again. When a repeat fails, its failing files also run once alone, only to tell the reader whether the failure needs its neighbours. That result cannot change the exit status.

"Names its files completely" means that Bun exited with status 1, the JUnit file parses, its suites are exactly the files of the batch, and at least one suite has a failure. Bun 1.5.0 was checked with a failing assertion, a missing import, an error at module load, a late error, a failing hook and a test timeout. Each appears as a failure of its own file. A test that calls `process.exit` leaves no JUnit file, so it stays red. The report only decides whether a repeat is allowed and which names to print. A shard turns green only because the whole batch passed.

## Files

NEW `scripts/ci/batch-failures.ts`. Usage: `bun scripts/ci/batch-failures.ts <junit.xml> <file>...`. Prints one failing file per line and exits 0, or exits 3 with a reason when the report is incomplete. Exports `failingFiles(xml, files)` for tests.

MODIFY `scripts/ci/run-bun-test-batches.sh`

- `run_test_once` adds `--reporter=junit --reporter-outfile=<temp>`. On an ordinary failure it sets `LAST_FAILED_FILES` from `batch-failures.ts`, or leaves it empty.
- The main loop replaces `exit "$status"` for an ordinary failure with a record of the batch, its failing files and its status, and continues.
- After the loop, `repeat_failed_batches` applies the table above. `BUN_TEST_SHARD_LIMIT_SECONDS` is the job limit minus three minutes, set by each job in `ci.yml`. A repeat starts only if the time used so far plus three times the first duration of that batch stays below it. A repeat, the diagnostic single-file runs and the sweep after a crash also get the remaining time as their process deadline, and the summary is written before the first repeat starts. Without the variable there is no limit, as in local use.
- Every flaky file prints `::warning title=Flaky test::<file> failed once and passed when shard <n> batch <m> was repeated` and a row in the job summary.
- The two lines that say nothing is retried are replaced.

MODIFY `tests/ci-workflows/ci-crash-disposition.test.ts`: the fake Bun writes JUnit files, and these cases change or are added.

| Case | Expected |
|---|---|
| `assert`, fails twice | status 1, both batches ran, one repeat with the same files in the same order |
| fails in the batch every time, would pass alone | status 1 |
| `flaky`, the repeat passes | status 0, warning and summary name the file |
| four failing batches | status 1, no repeat |
| a shard limit that leaves no time | status 1, no repeat, reason printed |
| no report, a report that lacks a file, a report with an unknown file | status 1, no repeat |
| the repeat crashes or times out | status 139 or 124 |
| crash or timeout in a batch | unchanged, second batch never runs |

NEW `tests/ci-workflows/ci-batch-failures.test.ts` for the parser, including a run of the pinned Bun over real failing fixtures.

The workflow comment above the `test` job and `structure/ops/cross-platform-ci.md` say that nothing is retried. Both change here.

## Verifier

`bun test --isolate tests/ci-workflows/ci-crash-disposition.test.ts tests/ci-workflows/ci-batch-failures.test.ts tests/ci-workflows/ci-shard-balance.test.ts`. The first file executes the runner script. Every new case must fail against the current script.
