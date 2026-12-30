# AGENTS.md

Guidance for AI agents (and humans) working on or reviewing this repository.

## What this project is

opencodex (`ocx`) is a universal provider proxy for OpenAI Codex and Claude Code:
one local proxy that lets Codex CLI/App/SDK and Claude Code use many LLM
providers (Claude, Gemini, Grok, DeepSeek, Ollama, and more). The runtime is
Bun-native TypeScript with no separate server compile step.

## Repository layout

- `src/` — proxy runtime: routing, provider adapters, config, management API.
- `tests/` — Bun tests in domain directories that mirror `src/`
  (`tests/<domain>/*.test.ts`; `providers/` and `adapters/` have one more
  level for the larger vendors). `tests/test-layout.test.ts` holds the short list
  of domain directories and rejects a test at the root, in an unknown or deeper
  directory, under `helpers/` or `fixtures/`, or with a file name another domain
  already uses. There is no per-file map: put a new test in its domain directory.
  Shared helpers in `tests/helpers/`, fixtures in `tests/fixtures/`, broader
  scenarios in `tests/e2e-style/`. Existing source-oracle tests resolve the repository
  through `tests/helpers/repo-root.ts` (`repoRoot()`, `repoPath()`,
  `helperPath()`, `fixturePath()`), never `import.meta.dir + "/.."`.
  `scripts/arch/test-behavior-roster.txt` records every case; see
  "Removing or renaming a test case".
  History: `devlog/_fin/260905_test_modularization_and_windows/`.
- `gui/` — React + Vite dashboard; packaged output is served from `gui/dist`.
- `app/` — native macOS WidgetKit extension bundled into the Tauri desktop app;
  `MenuBarCore` is its snapshot model/formatting layer. Its tests are
  executables, not XCTest bundles — Command Line Tools ships neither a usable
  XCTest module nor the swift-testing runtime.
- `docs-site/` — public docs (Astro + Starlight), deployed to GitHub Pages.
- `structure/` — maintainer invariants and architecture notes; read before
  changing shared subsystems. [`structure/INDEX.md`](./structure/INDEX.md) is the
  reading order and the source-ownership table, and
  [`structure/AGENTS.md`](./structure/AGENTS.md) defines the ownership rules.
  Review every document mapped to a changed source area in the same change.
  Update the authority when its contract changes and any dependent whose local
  explanation or consequence changes. `bun run structure:check`
  (wired into the suite by `tests/ci-workflows/structure-ssot.test.ts`) fails on a
  doc that names a path this tree no longer has, on an invariant whose test is
  gone, and on a new `src/` area nobody claimed.
- `scripts/` — release and maintenance tooling; `scripts/release.ts` is the
  release authority.
- `desktop/` — Tauri v2 desktop shell, bootstrap UI, and compiled proxy sidecar preparation.
- `devlog/` — planning and investigation notes, tracked in this repository. See
  "The `devlog` directory" below for what may and may not go there.

Read the nearest nested `AGENTS.md` before changing files in a scoped
directory (`src/`, `gui/`, `docs-site/`, `scripts/`, `.github/`).

## Rust development

Read the [proxy roadmap](devlog/_plan/261219_rust_proxy/00_roadmap.md) before porting.
Keep TypeScript authoritative. Exercise both implementations with the same
boundary cases under [the test rules](#test-discipline).
For parallel builds follow the [disk and kache guide](native/BUILDING.md): use separate
worktree targets, no incremental builds, and run `bun scripts/rust-preflight.mjs`
before heavy local builds. Stop on refusal. Never change global settings or purge
another worktree. Neither CI nor contributors need kache.

Keep tests near their contract. Do not generate empty crates up front.
Use the [end-to-end checklist](devlog/_plan/261219_rust_proxy/10_e2e.md) for port claims.

## Code, Test, and Comment Discipline

### Hard size and complexity caps

SLOC excludes blank and comment-only lines. Raw lines include both.

| Scope | Maximum per file |
| --- | ---: |
| Production TS, JS and TSX in `src/` and `gui/src/` | 500 SLOC |
| Scripts | 600 SLOC |
| Tests, including GUI tests | 800 raw lines |
| Rust (`.rs`), aiming for 300–600 lines per responsibility | 1,000 lines |
| CSS | 800 lines |

Honor stricter checks in the checkout. Where `scripts/file-size-ratchet.ts`
rejects new Rust files at 1,000 lines, keep them below that threshold.

Limit each function to **200 code lines** and **40 cyclomatic branches**.
Class inheritance chains may span at most **3 edges**.

Existing overages have **zero growth**. Keep baselines downward-only with
`Math.min(previousCap, measuredValue)`. Never raise or drop a cap in any
baseline or ratchet JSON file. Use `check:baseline-tamper` to compare limits
against the trusted base. In `scripts/ratchets.json`, only `test-files-total`,
`test-lines-total`, `prod-comment-lines-total` and `repo-comment-lines-total`
are advisory snapshots. `check:ratchets --update` refreshes them in either
direction. The other ten metrics, including `arch-exceptions-total`, have
hard ceilings. All fourteen keys are required. Per-PR growth and comment
checks still apply. If two changes touch a capped file, check their
combined size and simplify or split by responsibility before merging.

### Test discipline

Default to **0 new tests**. Pure refactors and dead-code deletions add none.
Add a permanent test only for a real behavior boundary such as data loss,
security, authentication or access control (ACLs), a race between concurrent
operations, a wire or parser contract, or cross-platform path handling.
Prefer extending an existing case or test file. If it is full, consolidate
duplicates or separate distinct contracts. Never create a sibling just to fit a cap.

Apply the **two-edit rule**. The test must fail when an edit breaks the
contract and pass when an edit only refactors its implementation. Assert an
observable result, state change or error. Run moved cases in isolation to
catch dependencies on state left by earlier tests.

Do not add source-oracle greps of `src/` or `gui/src/` (including
`readFileSync('src/...')`), `toHaveClass`, `toHaveStyle`, static markup
string scrapes, self-assertions, or a bare `toHaveBeenCalled` without an
output or state assertion. Never leak global `mock.module()` overrides
across tests.

### Comment discipline

Default to **0 new comments**. Use names and control flow that explain the code.
When a constraint needs explanation, say why in **at most 4 lines**. Preserve
load-bearing `SAFETY:` and `INV-*` anchors, security and OS constraints
such as `O_NOFOLLOW` and `CP949`, licenses, and compiler or linter directives.

Omit apologies, permission slips, narration of the code, ASCII dividers
(`// ===`, `// ---`), `Arrange/Act/Assert` headers and commented-out code.
Do not add bare issue numbers such as `#1234`, Wave, Phase or PR history,
linkless TODOs or JSDoc types that repeat TypeScript annotations.

### Architecture and anti-bloat discipline

Delete unused internal exports and superseded code in the same PR. Introduce
no import cycles or one-line re-export shims outside index files. Name each
module for its responsibility. Do not add catch-all files named `helpers.ts`,
`utils.ts`, `misc.ts` or `common.ts`.

## Optional subsystems stay off the core path

`src/lab/` (Compatibility Lab) is opt-in. A user who configures one provider and
one model — no routing profile, no Lab — must execute no Lab code and start no
Lab timer.

Three files carry every such user's request path and must not reach `src/lab/`,
directly or transitively:

- `src/router.ts`
- `src/server/lifecycle.ts`
- `src/server/responses/core.ts`

`tests/lab/core-lab-boundary.test.ts` enforces this by walking the runtime import
graph and printing the offending chain on failure. It is not a style rule: the
original violation hid in a six-hop chain
(`assemble → quota → auth-api → native-main-admission → lifecycle → lab`) where
no single file looked wrong, and it pulled ~69 Lab modules into every install.

An optional subsystem registers into a core-owned slot at activation instead of
being imported. The existing seams are `src/server/passive-route-linker.ts`,
`src/routing/compatibility/provider-slot.ts`, and
`src/lib/optional-shutdown-hooks.ts`.

`src/server/index.ts` is deliberately exempt: a composition root is supposed to
know which optional subsystems exist. Its obligation is the gate, not the import
— activation must stay behind `labActivationRequired`, and it must stay
synchronous. Everything between `Bun.serve` and the return of `startServer` runs
in one synchronous turn, which is what guarantees a policy route can never be
evaluated before its evidence provider is registered. The synchronous
subagent-fallback chain has nowhere to await, so an `await` added before the
activation block would silently reroute subagents to a different model than the
operator configured.

That one is enforced too, in the same file: a scan reads the window between the
`Bun.serve` call and the `labActivationRequired` check and fails on any `await`
that would suspend `startServer` itself, plus on `startServer` being declared
`async`. It has to ignore comments, string bodies, and nested functions to be
usable, because the window legitimately contains three awaits inside the
`server.stop` closure and two comments that mention the word. Until it existed,
this paragraph was the only thing holding the guarantee.

Design and audit history: `devlog/_fin/260814_lab_core_decoupling/`.

## The `devlog` directory

Planning notes, triage matrices, and investigation artifacts live in `devlog/`,
tracked like any other documentation. There is no submodule and no private
mirror. It was a private submodule until the pointer churn outgrew its value:
1723 commits touched the gitlink, and `dev`, `preview`, and `main` each carried a
different pointer, so every branch move and promotion dragged a diff.

- `devlog/_plan/` — units still open, one directory per unit, decade-numbered
  docs.
- `devlog/_fin/` — closed units, moved here once a terminal outcome is recorded.
  A `_fin` unit is a record of work already visible in public git history.
- `devlog/_chase/` — external reference material for parity comparisons.
  Reference *clones* are gitignored: they are third-party source carrying their
  own licenses and have no business in this repository's history.

Build and typecheck do not read `devlog/`. `privacy:scan` reads it to keep public
development notes safe to publish.

Two mechanical guards in `tests/ci-workflows/repo-hygiene.test.ts` back this up: no `160000`
gitlink may be tracked anywhere, and neither the vendored reference clones nor
the security triage excised before publication may reappear in the index. Both
were driven red once to prove they are not vacuous. The gitlink assertion exists
because a gitlink in a tree CI does not initialize breaks `actions/checkout` for
every contributor, which happened twice.

## Security working notes

**Security work is done in scratch space, never in a tracked directory.** That
includes unreleased findings, severity assessments, draft advisories, exploit
or bypass reasoning, reproduction steps for an unfixed defect, and
pre-disclosure patch plans.

Use `.tmp/` in the working tree (already gitignored) or a `mktemp -d` path.
`devlog/` is **not** an acceptable location — it is a public directory in a
public repository, so anything committed there is disclosed the moment it is
pushed, and the history is not practical to purge afterwards. A private
repository is not acceptable either: it gets cloned across machines and CI and
outlives the embargo.

**This binds maintainers exactly as it binds contributors and agents.** The rule
has been violated by maintainer-authored triage before: two units of open
security review accumulated under `devlog/_plan/` and had to be excised before
this directory could be published. Seniority is not an exemption, and "it is
only in the private half" is no longer a thing that exists.

The test to apply before writing a security note into `devlog/`: **is there
already a public diff that reveals this weakness?** If the fix has shipped, the
writeup discloses nothing new and belongs in `_fin/`. If it has not, the note is
pre-disclosure material and goes to scratch. That distinction is why closed
hardening records stay in the tree while open triage does not.

Only the published outcome reaches a repository — the fix itself, its
regression test, the release note, the advisory once it is public. Draft the
advisory in scratch space and delete the scratch directory once the advisory is
live.

This applies to `AGENTS.md`-following agents as much as to humans. If a task
asks you to write up a security finding, put the write-up in scratch space and
say where it is; do not add it to `devlog/`, `structure/`, or `docs-site/`.

## User-consent actions

Some actions write to the **user's own accounts and identity** rather than to
this repository, and an agent must never perform or auto-answer them. One example
is starring the repository on GitHub, which only comes up when
an agent is *running* opencodex — not when it is working on this codebase.

The rule lives in [`AGENTS_INSTALL.md`](./AGENTS_INSTALL.md), which is the file
an installing or operating agent reads. It was moved out of here because a
development-facing file is the wrong place to trigger on it: this file is loaded
for every code change, and the consent boundary applies to none of them.

What matters for development work: the enforcement is code, not prose —
[`src/cli/agent-driven.ts`](./src/cli/agent-driven.ts),
[`src/cli/star-prompt.ts`](./src/cli/star-prompt.ts), and
[`src/server/management/sidebar-routes.ts`](./src/server/management/sidebar-routes.ts),
covered by `tests/server/startup-prompt.test.ts`, `tests/cli/agent-driven.test.ts`, and
`tests/server/sidebar-routes.test.ts`. If you add another action that spends the user's
identity, credits, or reputation, gate it the same way rather than relying on a
prompt an agent can answer, and document it in `AGENTS_INSTALL.md`.

**Be clear about what that enforcement is and is not.** The management endpoint
requires a dashboard session, which stops the casual path — an agent that would
have POSTed there because the endpoint existed, and one holding only the admin
token. It is not a technical barrier against a determined local agent: a process
running as the user can mint its own session from the loopback dashboard
bootstrap, and can skip the proxy entirely by running `gh` itself. Every local
credential is equally reachable by both the browser and the agent, so no check
inside this process can tell them apart. The real boundary is the rule above, and
it binds you regardless of which mechanism is within reach.

## Commands

```bash
bun install
bun run typecheck      # bun check --no-script --noEmit (strict)
bun run test:changed   # import-graph tests against the resolved `dev` merge base
bun run test           # full tests/ suite (default before review)
bun run lint:gui       # GUI eslint
bun run privacy:scan   # credential/privacy scan used by CI
bun run check:arch     # every src/ and gui/src/ module is reachable from a production entrypoint
bun run check:test-roster # no test case disappeared without a recorded reason
bun run structure:check # structure/ doc-map, ownership, and invariant-binding gate
bun run structure:index # regenerate structure/INDEX.md from structure/manifest.json
bun run build:gui      # Vite GUI build
```

For the [discipline rules](#code-test-and-comment-discipline), check the
scripts in the checkout's `package.json` before running these commands.
If a check is missing, review its rule directly and report the gap.

```bash
bun run lint:root              # lint runtime and scripts
bun run check:ratchets         # enforce quality ceilings and report growth totals
bun run check:source-oracles   # detect tests that grep implementation files
bun run check:function-budgets # check function size and complexity
bun run check:comments         # check comment discipline
bun run check:test-quality     # detect weak assertions and test isolation issues
bun run check:vague-modules    # flag catch-all module names
bun run check:unused-exports   # find unused internal exports
bun run check:baseline-tamper  # reject raised or missing caps
```

`skills/ocx/` is the operating reference for the CLI — what an agent reads to *drive* a running
proxy, as opposed to [`AGENTS_INSTALL.md`](./AGENTS_INSTALL.md) (installing and operating consent)
or this file (changing the codebase). Its surface map is generated:

```bash
bun run skill:surface        # regenerate after adding a capability
bun run skill:surface:check  # what CI asserts
```

`tests/ci-workflows/skill-ocx.test.ts` fails if the committed map drifts from `src/cli/capabilities.ts`, and
also if the hand-written pages name a command the registry does not have. That second check is not
hypothetical: it caught a documented `ocx request-history` that never existed.

Run the test suite for a change; `bun run test` is the default before a
non-trivial PR is marked review-ready or approved. During implementation, use
focused files or `bun run test:changed` for faster feedback.

If a full local run is disproportionately expensive for the task or available
resources, including contention across concurrent worktrees, run at least the
focused regression tests that exercise the changed behavior. This is a scope
exception, not permission to skip testing or ignore a failing test. Record why
the full run was impractical, the exact commands and results, and the coverage
left to CI in the PR's Verification section. Never describe an unrun suite as
passing. Run `bun run typecheck` before review readiness as well.

`bun run test:changed` follows Bun's parsed module graph, so it cannot discover
dependencies expressed through subprocesses, source files read as data, or
golden/derived files. Run those relevant regression files explicitly. If a
focused set cannot reliably cover the change, keep the PR in draft until the
broader validation is available.

After pushing, inspect the required CI for the current PR head. Missing,
awaiting-approval, skipped, cancelled, or older-head results are not passing
evidence. Required checks must actually complete successfully before merge.
The repository does not install an automatic pre-push validation hook;
`bun run prepush` remains available as an explicit comprehensive check.

Do not rerun passing checks on unchanged code merely for additional confidence.

## Replacement cutover

A pull request that adds a replacement for existing code finishes the switch in the same
pull request:

1. Move every production caller to the replacement.
2. Delete the old code, obsolete tests, locale keys and feature flag. Keep coverage of surviving contracts.
3. Pass `bun run check:arch`.

Test-only callers do not count as use. `check:arch` walks the
imports, type imports included, from `scripts/arch/entrypoints.json` and fails on any module,
stylesheet or JSON file under `src/` or `gui/src/` that no production entrypoint reaches. Add an
entrypoint only for a file that something outside the import graph really starts, and name what
starts it in `declaredIn` or `loadedBy`.

A cutover that needs more than one pull request lists each unreachable file in
`scripts/arch/exceptions.json` with an `issue` (a number, or a phase described in that file), an
`owner` and an `expiresAt` at most 30 days away. The check fails once that date has passed, and also
when a listed file becomes reachable or is deleted, so remove the entry in the change that does
either. Do not extend a date to get a green run: wire the module in or delete it.

A compatibility alias or flag that has to stay states its removal version in a comment beside the
code.

The `static` job of CI runs `check:arch` and `check:test-roster`, the latter against the base of the pull
request. Run both before you push, because they take seconds.

### Removing or renaming a test case

`scripts/arch/test-behavior-roster.txt` tracks each `describe > test` path under
`tests/` and its declaration count. Run `bun run check:test-roster --update`
to record new cases before merging or deleting test files. Moving a case
between files needs no removal entry if its path stays the same. Adding an
outer `describe` also qualifies when the full old path remains a suffix of
the new path (`--moved` lists these cases).

Record deletions and renames in the `removals` array of a numbered JSON shard
under `scripts/arch/test-roster-removals/`. List each old path once across all
shards as `name`, with a specific `reason`. Include `replacedBy` for a rename
and `count` for multiple removed declarations.

Record renames first, then run `bun run check:test-roster` and review every
missing case. If all remaining deletions share a category and reason, use
`bun run check:test-roster --consolidate <category> --reason "<text>"`.
Choose `consolidated`, `oracle-replaced`, `slop-pruned` or `duplicate-removed`.
This records **all** outstanding removals in the shards. Review the generated
changes. Use `--update` separately when recording new cases.

Never drop roster lines by hand. Run `bun run check:test-roster --base origin/dev`
to check for roster losses and test growth. For a stacked PR, use the fetched
parent branch as the base. Review assertions and table rows separately.

## What a green pull request does not tell you

Two branches can pass independently and fail together. Check shared
[size limits](#hard-size-and-complexity-caps) and exhaustive declarations
against the combined changes before merging.

### Anything exhaustive over a union

A locale catalog, a `satisfies Record<Union, ...>`, a hand-maintained roster, a count in
generated documentation. Adding a member to the union in one branch while another branch
adds a consumer keyed by it produces a merge that typechecks in neither direction.

Derive counts and member lists from the registry they describe. Two branches
that each add a provider can independently record the same new count, leaving
the combined list one provider short in the docs.

## Minimal containers and agent sandboxes

Fresh dev containers and agent sandboxes (Cursor Cloud, devcontainers, CI
images) often ship Node but not Bun. Install it first:

```bash
curl -fsSL https://bun.sh/install | bash   # installs ~/.bun/bin/bun
export PATH="$HOME/.bun/bin:$PATH"
bun install && (cd gui && bun install)
```

Run the proxy with `bun run src/cli/index.ts start --port <port>`. `/healthz`
reports status, `/` serves the dashboard, and the management API requires the
admin token the server writes to `$OPENCODEX_HOME/admin-api-token` at startup.

`bun run test` has five known environment-only failures in such containers.
They are not regressions; do not re-investigate them:

- `service diagnostics > status summary exposes the service log path`,
  `CLI subcommand help > status prints diagnostics without starting the proxy`,
  and `CLI subcommand help > invalid service and codex-shim usage include
  remove alias` require a running systemd init; in a container PID 1 is
  typically `tini` or another minimal init, so service commands report
  "systemd not found".
- `package tree integrity > an in-place rewrite of the same byte length is
  still a replacement` and `Codex Log Guard inspection > repeat inspection is
  memoized and invalidated by a write` rely on filesystem mtime granularity
  that some container filesystems do not provide.

## Issues and pull requests (agents)

Agent-created issues and PRs must use the repository templates. The gates
below enforce them, so a freeform or mismatched submission is rejected rather
than nudged.

- **Creating an issue:** open it through the template chooser and use the
  matching form in `.github/ISSUE_TEMPLATE/` — `bug_report.yml` (Bug report),
  `feature_request.yml` (Feature proposal), `documentation.yml`
  (Documentation), or `provider_compatibility.yml` (Provider or API
  compatibility). Keep the form's section headings exactly as generated;
  `enforce-issue-quality` validates the headings and closes untemplated or
  mislabeled issues (`.github/ISSUE_TEMPLATE/config.yml` disables blank
  issues, so there is no freeform fallback).
- **Opening a pull request:** fill every section of
  `.github/PULL_REQUEST_TEMPLATE.md` (Summary, Verification, Checklist).
  `enforce-target` rejects empty, thin, or malformed descriptions. If the PR
  changes files under `gui/`, include a screenshot of the UI change in the
  description; the check re-runs on description edits until the screenshot is
  present. Drag the image into the description editor rather than committing it:
  an image on your branch rides the squash merge into `dev`. Maintainers
  uploading from the command line use the `pr-assets` branch and link by commit
  SHA. Never commit screenshot evidence to the PR branch — the squash merge carries
  it into `dev`, which is how `docs/pr-assets/` and its siblings grew until
  they were deleted; `tests/ci-workflows/repo-hygiene.test.ts` now rejects
  those folders. When the PR resolves an issue, add
  `Closes #<number>` to link it. GitHub auto-closes the linked issue only
  when the PR merges into the default branch, which is `dev`, so a linked issue
  closes when its pull request merges.
- **Landing another author's work:** reimplementing, superseding, carrying, or
  rebasing someone else's pull request requires a `Co-authored-by` trailer
  naming that author, in the description or in a branch commit so it survives
  the squash. Saying it in prose is not equivalent — the trailer is what GitHub
  reads for the contributor graph, and a sentence in a commit body is read by
  nothing. This repository did it both ways for months: `53c09a247` says "Clean
  reimplementation of #3193" and names the author in a trailer, `5734a1caf` says
  "Reimplements #2797 by @rrmlima" and names nobody, so that contribution is
  invisible on its author's profile. The 27 landings already in that state are
  recorded in [`CREDITS.md`](./CREDITS.md); `missing_coauthor_credit` in
  `.github/scripts/pr-carry-attribution.cjs` is why the list should not grow.

## CI policy (owner-approved 3-stage policy — do not change)

- **Stage 1 (default PR):** Pull requests run the **fast Ubuntu subset by default**: `static` (concurrent
  Track A typechecks + Track B scanners via `scripts/ci/run-static-checks.ts`, plus the JS semantics corpus
  and nine repo-wide `tests/` guards), `gates` (release checks, full GUI build, storage-policy/api-usage
  families, and Stage 1 affected GUI tests via `scripts/ci/affected-gui-tests.ts`), and `test changed`
  (`scripts/ci/affected-tests.ts`, up to about 600 recorded test-seconds). A CI, harness, toolchain or
  dependency change selects the four full hosted Ubuntu shards instead of `test changed`.
- **Stage 2 (opt-in expanded PR / train verification, by label):** Set labels when creating the pull
  request. Changing any CI label cancels an in-progress run that already read labels and starts it again.
  Other labels do not touch a run. A requested job that did not run fails the `ci` check.

  | Label | Adds / Behavior |
  | --- | --- |
  | `ci:train` | Stage 2 batched train lane: four hosted Ubuntu shards, full GUI test suite, and automatic Windows shards (8) when Windows-sensitive |
  | `ci:full` | the four hosted Ubuntu shards + full GUI test suite, for any changed path |
  | `ci:windows` | the Windows release set, eight shards |
  | `ci:macos` | the four macOS shards |
  | `ci:no-reuse` | disables PR-scoped incremental slice reuse and forces 100% fresh execution |

  Use `ci:train` on batched integration/train PRs, `ci:full` when a change reaches shared contracts the
  import graph cannot see, and a platform label for one risky change. The account has five macOS slots, so
  do not add `ci:macos` by habit.
- **PR-scoped incremental slice reuse (`scripts/ci/slice-reuse.mjs`):** On same-repository PRs (never any
  fork, including collaborator forks; never `dependabot*`, `renovate*`, or `github-actions[bot]`; never
  `dev` pushes or manual dispatches), `changes` hashes each slice's inputs (including lockfile/workflow/
  harness foundation) and skips unchanged green jobs or individual test shards in 0 seconds when a
  direct-execution green witness exists on the same PR. `ci` and `rust-crates` fail closed by re-verifying
  every reused witness live against GitHub Actions API and the run-scoped manifest artifact; `changes` fails
  open (runs fresh) on any API or parse ambiguity. Separately for runner placement, untrusted contributor
  forks and Dependabot/Renovate PRs stay 100% on GitHub-hosted runners, while non-bot fork PRs with
  `OWNER`/`MEMBER`/`COLLABORATOR` association may use `lidge` when `LIDGE_RUNNERS=on` (and still never reuse
  slices).
- **Stage 3 (release evidence):** Merged pull requests are verified in batches by a manual `dev` dispatch
  (`MAINTAINERS.md`, "Batched merges"). Only a successful complete `lane=all` run on `dev` (100% fresh
  execution, **zero** slice reuse) is release evidence, for its exact dev commit. A pull request run, with
  or without labels, and a narrower manual lane are not.
- The Windows part of `lane=all` runs the tests that can differ on Windows plus core paths
  (`scripts/ci/windows-test-set.ts`). `windows-full.yml` runs the complete suite there (no reuse). It blocks
  nothing; file and fix what it finds.
- To check single test files on a hosted Windows runner before `ci:windows`, run
  `gh workflow run windows-files.yml --ref <branch> -f files="tests/windows/x.test.ts"`. It is a diagnosis
  and replaces no required check.
- A shard runs all its batches after a test failure and repeats a failed batch once, whole and in the same
  order. A pass is reported as flaky in the job summary. Fix a flaky test instead of relying on the repeat.
  A crash or a timeout is never repeated.
- A manual `lane=all` dispatch is a **batch check on `dev`**, never a per-PR gate.
  One run is 37 jobs (12 Windows, 9 macOS, 16 Linux) and several runner-hours, and the
  account has only five macOS slots (a macOS job can queue), so per-PR dispatches starve
  every other check. On 2026-10-27, parallel agent lanes dispatched 48 of them in twelve hours (about 13,000
  runner-minutes). The queue passed 200 runs, and ordinary PR checks waited hours to start.
  - Merge a pull request, including a Windows- or macOS-sensitive one, on its green PR
    CI. After a batch of merges, run one `gh workflow run ci.yml --ref dev` as described
    under "Batched merges". If it is red, stop merging and fix `dev` from that batch.
  - Do not dispatch `lane=all` for a PR branch. Run it once for a batch on `dev`;
    never re-dispatch merely because the head moved or rerun to green. Cancel your
    own superseded dispatches with `gh run cancel`.
  - Every description edit or label change starts a `PR gates` run. Batch those edits, and keep the
    number of agents working pull requests in parallel small. Merging or closing a pull request cancels its unfinished CI runs.
- **Never** add a `dev` push trigger, or macOS/Windows jobs that run on Stage 1 PRs without a label, or
  slice reuse on `workflow_dispatch`/`release.yml`/`service-lifecycle.yml`/`windows-full.yml`. PRs that
  weaken this policy will be closed.

## Branch policy

- `dev` — the single development and integration branch, the repository default
  branch, and the target for every ordinary pull request. Preview and stable
  releases are built from eligible commits on this line, with versions stamped in
  build checkouts.
- `main` and `preview` were deleted once the single-branch model was in place.
  Their released history remains reachable through tags; they are not
  integration, promotion, or review targets, and no workflow may trigger on or
  check out either branch.

Bun-native TypeScript on `dev` is the only runtime line. If native code
returns, the expectation is an incremental module (for example Rust via N-API)
landing on `dev`, not a second full-runtime branch.

Stacked child pull requests that target another **open** PR's head branch are
an intentional review workflow, not an alternate integration line. The
**`enforce-target`** check skips the wrong-base gate for those children; after
the parent lands or closes, retarget the child to `dev`.

Rebase pull requests are welcome. Bringing a stale branch onto the current head
is ordinary maintenance — open it as a normal pull request and name the source
commits in the description.

The **`enforce-target`** CI check rejects pull requests whose base is not
**`dev`** (stacked children excepted), and rejects empty, thin, or malformed
descriptions. If changed paths include files under
`gui/`, include a screenshot of the UI change in the description; the check
re-runs on description edits until the screenshot is present. Drag the image
into the description editor rather than committing it, or, when uploading from
the command line, use the `pr-assets` branch and link by commit SHA.
Contributor PRs (authors without repository push permission) open in draft and
stay there until a four-box review-readiness checklist in the description is
complete: required local validation passed with its scope documented, branch
on the latest `dev` commit, all correct Codex and CodeRabbit findings fixed,
and the ready-for-review confirmation. When all
four boxes are ticked the gate marks the PR ready and notifies the maintainers
listed in `MAINTAINERS.md` (excluding the author). Completion is bound to the
exact commit the PR head pointed at: if new commits are pushed afterwards, the
gate moves the PR back to draft, resets the checklist and the notification,
and asks the author to test and tick the boxes again against the latest code.
Before a completion is accepted, the gate verifies the checklist claims it
can check itself: the branch must be on the latest `dev` commit or at most
10 commits behind it, and Codex/CodeRabbit findings must be resolved. The
local-validation box is an author attestation only — fork contributors cannot start
repository CI; a maintainer has to — so the gate never disproves it; a new
push still resets every box. A disproved claim unticks the matching box and
keeps the PR a draft.
As with approval requirements in [`MAINTAINERS.md`](./MAINTAINERS.md), the
wrong-base rule is a CI check rather than a branch rule. The branch itself is
protected: `dev` requires a pull request and blocks force-pushes and deletion.
For `dev` only, a current maintainer with GitHub `maintain` or `admin` access may
explicitly integrate through a PR without another maintainer approval, including
their own PR, under the policy in `MAINTAINERS.md`. Record the decision and exact-head
CI evidence; keep outstanding maintainer objections and security review separate.
The bypass is PR-only, so a direct push to `dev` remains rejected regardless of
local hook settings. Contributor review rules remain unchanged.

[`MAINTAINERS.md`](./MAINTAINERS.md) is authoritative for review and merge
policy (approvals, CI requirements, security review, promotion). This file
summarizes; it never overrides it.

## Review guidelines

These rules apply to all code reviews on this repository, including automated
reviewers (Codex, CodeRabbit).

- **Language:** always review in English, regardless of the PR or issue
  language. Be detailed and specific: name the file and line, describe the
  concrete failure mode, and suggest a fix. Avoid vague or purely stylistic
  commentary.
- **Branch targeting:** flag any base other than `dev` unless a stacked child
  targets the head branch of an open parent PR. Retarget the child to `dev`
  when the parent merges or closes.
- **Security boundary (highest priority):** changes touching authentication,
  credential/token handling, OAuth flows, GitHub Actions workflows, release
  automation (`scripts/release.ts`, `.github/workflows/release.yml`), or
  dependency installation require explicit security review per
  `MAINTAINERS.md`. Treat token logging/serialization, secret exposure,
  workflow permission escalation, and mutable third-party action refs as
  release blockers.
- **Runtime constraints:** the proxy is Bun-native. Flag Node-only APIs,
  assumptions about a compile step, or code paths that break `bun run
  typecheck` / `bun run test`.
- **Tests:** apply [test discipline](#test-discipline) when reviewing coverage
  of changed behavior. Run the relevant focused files and use `bun run test:changed`
  for import-connected coverage. Follow the [validation policy](#commands)
  before review readiness.
- **Docs sync:** user-facing behavior changes should update `docs-site/` (and
  keep translated locales from contradicting the English source).
- **Privacy:** `bun run privacy:scan` must stay green; never introduce logging
  of request bodies, API keys, or account identifiers.
