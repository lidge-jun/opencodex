# wp3: labels and drafts

## Behavior

| Label | Adds to the pull request |
|---|---|
| `ci:full` | the five Linux shards instead of `test changed`, also when no changed path needs them |
| `ci:windows` | the Windows release set from wp4 |
| `ci:macos` | the four macOS shards |

Adding or removing a label starts a new run for the same commit and cancels the one in progress, as in goat2. That run writes a new `ci` check, so an old green result cannot stand in for a request made later. Labels written by the repository's own bot use `GITHUB_TOKEN` and start nothing. An unrelated label set by a person restarts the run too, including a full or platform lane in progress. The policy text asks people to set labels before they request a heavy lane. wp5 counts how often this happens.

The `changes` job reads the labels from the API when it runs, with the `pull-requests: read` permission it already has, because "Re-run all jobs" keeps the original event. "Re-run failed jobs" keeps the outputs of `changes`, so it asks for the same jobs as before.

Drafts run the same default lane. The readiness gate marks a pull request ready with `GITHUB_TOKEN`, and such an event starts no workflow. A skipped draft would stay unchecked.

Only people with triage access can add a label, so a fork cannot request these jobs itself. They run on hosted runners with `contents: read` and no secrets.

A label from a maintainer does not start unapproved fork code. The repository requires approval for all external contributors, and GitHub checks the pull request author as well as the person who caused the event. After a label change on a fork's pull request, a maintainer has to approve the new run.

## Files

MODIFY `.github/workflows/ci.yml`

- `on.pull_request.types`: `opened`, `synchronize`, `reopened`, `labeled`, `unlabeled`.
- `changes`: a `labels` step runs the new `scripts/ci/pull-request-labels.sh`, which reads every page of the label list and writes `full`, `windows` and `macos`. An API error or a malformed answer fails the job.
- `platform-windows` and `platform-macos` also run on a pull request whose output is `true`. On a pull request both use hosted runners.
- `ci`: the expectation table derives both jobs from the same outputs. The count of Windows results runs whenever Windows was requested.
- The policy comment at the top of the file states the new rule.

MODIFY `scripts/ci/windows-sensitive-diff.sh`: its notice names the `ci:windows` label.

MODIFY `tests/ci-workflows/ci-review-lanes.test.ts`, `ci-scope-reduction.test.ts`, `ci-concurrency-groups.test.ts`, `ci-test-lane.test.ts` and `ci-workflows.test.ts`: the jobs stay off without a label, run with it, and the aggregate fails when a requested platform job was skipped. New cases cover the five event types, a second page of labels, an API error, and that no job condition reads `draft`.

Two labels are created on GitHub at delivery.

## Verifier

`bun test --isolate tests/ci-workflows/ci-review-lanes.test.ts tests/ci-workflows/ci-scope-reduction.test.ts tests/ci-workflows/ci-concurrency-groups.test.ts tests/ci-workflows/ci-test-lane.test.ts tests/ci-workflows/ci-workflows.test.ts`. These evaluate the job conditions and execute the aggregate's shell.
