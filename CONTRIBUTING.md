# Contributing

Thanks for helping with opencodex.

- Start with the canonical guide: [Contributing](https://opencodex.me/contributing/)
- Pull-request quality contract: [Review readiness and author responsibility](https://opencodex.me/contributing/pr-quality/)
- Public user docs live in [`docs-site/`](./docs-site)
- Current maintainer invariants live in [`structure/`](./structure); start at [`structure/INDEX.md`](./structure/INDEX.md)
- Maintainer roles and merge policy live in [`MAINTAINERS.md`](./MAINTAINERS.md)
- Attribution for work landed through a maintainer carry lives in [`CREDITS.md`](./CREDITS.md)
- Planning and investigation notes live in [`devlog/`](./devlog); older retired notes remain in git history
- PR screenshots go in the pull request description, never on your branch: drag the image into the
  description editor, or, with push access, commit it to the `pr-assets` branch and link it by commit SHA
  (see that branch's README). Evidence images committed to a PR branch ride the squash merge into `dev`.

## Branches

- `dev` — the only integration target for pull requests and the repository
  default branch. Stable and preview releases are cut from eligible `dev`
  commits by the release workflow, which stamps the version into build
  checkouts.
- `main` and `preview` were deleted once the single-branch model was in place.
  Their released history remains reachable through tags; neither is an
  integration, promotion, or review target.

A stacked child PR may target the head branch of an open parent PR for
review. Retarget the child to `dev` when the parent merges or closes.
See [`MAINTAINERS.md`](./MAINTAINERS.md) for the review and merge policy
that applies to each PR.

Rebase pull requests are welcome: bringing a stale branch onto the current head
is normal contribution. Note the source commits in the description.

Agent-facing repository and review rules live in [`AGENTS.md`](./AGENTS.md).

For local development commands, architecture notes, and release workflow details, use the hosted
contributing guide above instead of duplicating instructions here.

Source development requires the `bun` CLI on your `PATH`. The published npm package bundles its own
Bun runtime for end users. Package scripts such as `bun run test` and `bun run prepush` may resolve
Bun through that bundled dependency.

## CI policy (maintainer decision — do not change)

- PRs default to the fast Ubuntu subset. Both `ci:full` and `ci:train` request all
  four Ubuntu shards and the full GUI suite. For batched PRs, `ci:train` also
  adds Windows coverage for Windows-sensitive changes. Use `ci:windows` or
  `ci:macos` for platform coverage and `ci:no-reuse` to force fresh checks.
- Reserve fresh, manual `lane=all` runs on `dev` for batches. Never add a `dev` push trigger.

## Pull request contract

A ready-for-review PR is the author's claim that the change is complete, understood, tested, and suitable for merging. Opening a PR does not transfer responsibility for the branch to maintainers.

- **You do not need permission to fix something.** An unplanned PR for a bug you
  hit is welcome, and several of this project's better fixes arrived exactly that
  way. Opening an issue first helps for larger or design-shaped work, but it is
  not an admission requirement.
- Authors own CI failures, coverage gaps, merge conflicts and review fixes.
  Report the exact verification commands and results.
- Default to **0 new tests**. Pure refactors and dead-code deletions add none.
  Prefer extending existing tests for real behavior boundaries. Under the two-edit
  rule, tests must fail on broken behavior and pass after an internal refactor.
- [Remove unused internal exports and superseded code](./AGENTS.md#code-test-and-comment-discipline)
  in the same PR. Baselines are downward-only. Never raise or drop a cap.
- Authentication, workflow, release automation, and dependency-installation
  surfaces need a maintainer to sponsor the change (`maintainer-sponsored`)
  before merge. Those are the places where a bad merge is expensive and hard to
  unwind, which is why they are the only pre-approved surfaces here.
- A PR that stalls with unresolved review feedback may be closed, with the reason
  stated. A closed PR can be reopened once the stated reason is resolved, or
  replaced with a clean one.

## Local validation and hooks

The suite uses Bun 1.5.0 (`testRunnerBun`) while the shipped runtime is 1.5.0.
`scripts/test.ts` finds a 1.5.0 binary on PATH or in `~/.bun/bin`, or uses
`OCX_TEST_RUNNER_BUN`; install that version locally if it is missing.
The roles remain independently checked even when their versions match. Release selection
requires a successful full cross-platform `lane=all` run on the exact candidate `dev` SHA.

Run `bun run test` before review readiness. If the full local suite is too costly
for the task or available resources, run at least focused regression tests for
the changed behavior. Document the reason, commands, results, and remaining
coverage in the PR. Follow [AGENTS.md](./AGENTS.md#commands) for the complete
validation policy; required CI must pass on the current PR head before merge.
`bun run prepush` remains an optional comprehensive local check.

```sh
bun run setup:hooks
```

This removes the unmodified, retired repository `pre-push` and `post-merge` hooks
from Git's resolved hooks directory, including linked worktrees and
`core.hooksPath` setups. Custom hooks are preserved. The managed post-merge hook
was retired because it executed pulled code on every merge; rebuild the packaged
dashboard explicitly with `bun run build:gui` after a merge that changes `gui/`
sources. Validation no longer runs automatically on every push; existing
contributors should rerun the setup command once to migrate their hooks.
