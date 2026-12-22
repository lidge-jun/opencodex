# Baseline

Measured on 2026-12-22 from the GitHub Actions API. Wall time runs from the creation of a run to its last job. Only first attempts that ended in success or failure count.

## Pull requests

| | OpenCodex | goat2 |
|---|---|---|
| Runs | 54 | 60 |
| Wall time, median and p90 | 20.6 and 67.2 min | 17.6 and 30.4 min |
| Runner time, median and p90 | 26.4 and 89.8 min | 35.0 and 105.6 min |

- `test changed` takes 12.0 minutes at the median and 20.9 at p90. Bun follows the import graph without a distance limit, so it selected a median of 1,155 and up to 2,938 of about 3,700 test files.
- 19 of the 54 runs executed all five Linux shards. Seven carried `ci:full`. In most of the others the only match was a `tests/fixtures/test-layout-expected*.json` file, which has to change whenever a test file is added.
- `gates` takes 4.9 minutes. 4 of them are the GUI tests, which also run when nothing under `gui/` changed.
- Waiting for a runner added up to 54 minutes to a shard at p90.

## Distance from the change

Recorded test-seconds selected for 53 recent pull requests that touch `src/`, cumulative by import distance.

| Distance | Median | p90 |
|---|---|---|
| 0, the changed test itself | 1 | 25 |
| up to 1 | 60 | 464 |
| up to 2 | 437 | 1,519 |
| up to 3 | 1,284 | 2,465 |
| all | 2,198 | 2,846 |

## Would the shorter selection have caught past failures?

28 pull-request runs since 2026-11-20 had a failing test job, a parsed file name and a known file list. With a budget of 600 test-seconds, 20 still fail. The other eight:

- Four failed on `docs-spanish-localization.test.ts`, which failed for nine unrelated pull requests at the time.
- One failed on a known intermittent test.
- Three failed once on a test three or more imports away. No link to the change is visible, and the cause was not established.

So no failure is confirmed as caused by the change and missed, and three are open. The sample is small. A shard stopped at its first failing batch, so later failures were never recorded.

## Full runs on dev

87 `lane=all` runs finished since 2026-11-13. 24 passed on the first attempt, 22 after a rerun and 41 failed. A failure may be a real defect.

Windows uses 14 shards and about 350 runner-minutes for about 74,800 tests. 119 of 3,447 files take half of the time.

## Would the smaller Windows set have caught past failures?

58 different test files failed in a Windows job of the last 90 `lane=all` runs, since 2026-11-16. 43 are in the set of 040. Of the other 15, three also failed on Linux or macOS in the same run. The remaining 12 failed only on Windows. Seven of them took 15 seconds or longer, which is the pattern of a slow runner or a blocked cleanup. Whether any of the 12 was a product defect was not checked.
