# Opt-in CI lanes

An ordinary pull request waits a median of 20.6 minutes for its checks, and one in ten waits more than an hour. Most of that time goes to tests that have little to do with the change. This unit keeps the default lane to static gates plus the tests closest to the change, puts every heavy suite behind a label or a dispatch, and makes one failing test cost one repeat of its batch instead of a 30-minute shard. Contributors get an answer sooner. Maintainers get a smaller release gate and a list of flaky tests.

Numbers and method are in [001_baseline.md](001_baseline.md). How other projects do it is in [002_proxy_survey.md](002_proxy_survey.md).

## Loop spec

| Field | Content |
|---|---|
| Archetype | Satisfy a written specification, one work-phase per cycle |
| Trigger | Owner request on 2026-12-22 |
| Goal | A default pull request finishes in 10 minutes at the median and 20 at p90, without queueing |
| Non-goals | Product code, new secrets or permissions, self-hosted runner changes, rewriting slow test files, the release in progress |
| Verifier | The contract tests named in each phase document, typecheck, `bun run structure:check`, `bun run privacy:scan`, then hosted runs |
| Stop condition | Every goalplan criterion has fresh evidence |
| Memory artifact | This directory and the session goalplan |
| Outcomes | DONE with hosted numbers, BLOCKED when the release does not finish, NEEDS_HUMAN for a policy change outside the request |
| Escalation | Anything that would weaken evidence for a published release |
| Resource bounds | None stated, host limits apply |

## Phases

| Phase | Document | Depends on |
|---|---|---|
| wp1 | [010_batch_runner.md](010_batch_runner.md) | the pinned Bun's JUnit output |
| wp2 | [020_affected_tests.md](020_affected_tests.md) | wp1 for the shared failure report |
| wp3 | [030_opt_in_labels.md](030_opt_in_labels.md) | wp2, because labels are defined against the default lane |
| wp4 | [040_release_lane.md](040_release_lane.md) | wp3, because `ci:windows` runs the same Windows set |
| wp5 | [050_policy_and_delivery.md](050_policy_and_delivery.md) | all of the above |

The branch starts at `35cb30fd0` and is rebased onto the released `dev` before it is pushed. It ships as one pull request, because the evidence policy pins the workflow and its helpers together and every split would need its own policy entry.

## Design decisions

An architect reviewed the code and proposed D1 to D5. This is what was kept and what changed.

| ID | Proposal | Decision |
|---|---|---|
| D1 | Keep going after failures. Retry an ordinary failing file once, alone, only with complete attribution. At most ten per shard | Changed after the audit. The whole failed batch is repeated once, because a file run alone would hide a defect that depends on the files before it. More than three failed batches means no repeat. A crash or a timeout still stops the shard at once |
| D2 | Rank tests by import distance and stop at a time budget. One runner. Report what was deferred | Accepted. The budget is 600 recorded test-seconds. Files that no module imports reach the tests that name them. The report is the job summary and log, which live as long as an artifact would |
| D3 | Exempt only the generated layout fixtures from the full lane | Accepted, plus the file-size baseline. The readers of both always run |
| D4 | Labels for Windows and macOS. Drafts are never skipped | Accepted. A label starts a new run, and the labels are read live so that a re-run sees them |
| D5 | An explicit Windows release list with a baseline, and the complete suite in its own lane | Changed. The set is derived by rules whose hash is pinned, and a pull request reports every file that leaves it. The reasons are in 040 |

## Audit

The first audit ended in FAIL with four blocking findings.

| Finding | Disposition |
|---|---|
| The release gate gets weaker | Kept. The owner approved it, and 040 says so |
| A label added later leaves an old green check | Fixed in 030 with the `labeled` and `unlabeled` events |
| Retrying one file alone hides order-dependent defects | Fixed in 010 by repeating the batch |
| Workflow and script exemptions miss indirect readers | Fixed in 020. Those paths keep the full lane |
| Floor test, line 311 of the evidence tests, excluded test families, partial reports, budget wording | Fixed in 010, 020 and 040 |

The second audit found two blocking gaps, both fixed. The report of files that leave the Windows set and the choice of GUI tests now run in `gates`, which has Bun and runs in both lanes. Repeats got a time limit. Two points stay as they are and are stated in 030 and 040: every label set by a person restarts the run, and the Windows report is a warning for the reviewer.

## Bypass record

| Field | Content |
|---|---|
| Tier and surface | Contract tests and the aggregate `ci` job on GitHub |
| Known bypass | A maintainer can merge with an admin squash before checks finish. The ruleset requires a pull request and no named check |
| Residual risk | A deferred test can fail after merge. The batch run on `dev` finds it, as it does today for the full suites |
| Final enforcement | The release evidence check, which refuses a commit without a complete `lane=all` run |
