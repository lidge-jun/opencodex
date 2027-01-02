# Cross-platform CI

`.github/workflows/catalog-async-contracts.yml` runs the Rust-owned Bun-module catalog contracts on Linux, macOS and Windows for affected pull requests or manual dispatch. A pull request is affected when it changes a module that the contracts load, a direct import of one, the fixture or the toolchain; tests/ci-workflows/ci-catalog-contract-paths.test.ts compares the filter with the imports. The portable fixture uses synthetic homes and cleared child environments. This read-only workflow has no secrets, publication step or release-eligibility effect.

## Update compatibility

`.github/workflows/update-compatibility.yml` runs on Ubuntu for every pull request into `dev`
and on manual dispatch from `dev`. Its read-only job runs
`bun scripts/ci/update-compatibility/run.ts` and uploads the JSON report, including failed rows.
It contributes no release evidence. The matrix in `tests/fixtures/update-peer/matrix.json` records
both peers, initial state, outcome and owning units for M01 through M14. Activating a row requires
a matching probe and an update to the expected scopes in tests/update/update-compatibility.test.ts.

Each active row requires all three peer fixtures and the verified Linux x64
[release home](release-home-fixtures.md) from v2.100.38. The runner reads the captured config's
unknown block and checks its format. It runs the candidate in fresh temporary homes.

- M10 exercises the candidate as the compatible reader. It starts the server on loopback,
  checks the configured provider and compares unknown JSON values after startup, a nested
  edit and deletion, and another save. It does not execute a previous proxy binary.
- M12 exercises the config and the eight [guarded stores](../state-formats.md#stores-in-a-newer-format)
  independently at their current format plus one. Each owner must report the expected refusal.
  The supervisor checks SHA-256 after worker exit, including SQLite sidecars and Responses spill
  data. Other files such as locks may change.

The schema 1 report names the checked-out commit. Each receipt hashes the JSON array of that
commit, the peer fixture hash and the receipt without its hash, serialized with `JSON.stringify`.
A pass covers only the executed portion. The report counts rows with nonempty `pending` arrays,
including U-04b on M10 and U-10b safe mode on M12. The other twelve receipts remain pending.
The test removes each of the three guards in isolation and checks that the corresponding row fails.

## Platform coverage

The [desktop membership contract](../runtime.md#codex-desktop-process-membership) has adapter regression coverage on every host and real PowerShell prefilter regression coverage with synthetic CIM rows on Windows in tests/clients/desktop-app-restart.test.ts. A skipped Windows lane does not exercise that native filter; uid-dependent POSIX cases in tests/clients/desktop-app-restart-posix.test.ts are skipped on Windows.

`.github/workflows/ci.yml` runs scoped Ubuntu checks for pull requests and has no push or
schedule trigger. By default PRs run `static`, `gates` and `test changed`. CI, harness, toolchain and
dependency changes select the full Linux suite instead of `test changed`.

`static` has the checks that need seconds: on pull requests it first extracts `scripts/check-baseline-tamper.ts`
(with `scripts/lib/repo-snapshot.ts` and `scripts/git-repository-env.ts`) from the trusted base commit (`HEAD^1`)
via `git archive` and verifies proposed baselines as data, then executes Track A (typechecks) and Track B
(scanners/linters) concurrently via `scripts/ci/run-static-checks.ts` without short-circuiting. Privacy,
structure, `scripts/file-size-ratchet.ts`, `check:lint`, `check:function-budgets`, `check:ratchets`,
`check:source-oracles`, `check:test-quality`, `check:vague-modules`, and `check:unused-exports` run
unconditionally on every pull request and dispatch regardless of `filters.ci`, alongside PR-diff
`check:baseline-tamper` and `check:comments` (`HEAD^1`, including stacked PRs, hashed into `slice-reuse.mjs`).
`ci`-scoped runs add type checking, `check:arch`, `check:test-roster`, `check:i18n`, `check:state-registry`,
the skill surface, GUI lint on GUI changes, the JS semantics corpus, and nine fast repo-wide `tests/`-scanning
guards (`test-layout`, `file-size-ratchet`, `fixture-dir-uniqueness`, `ci-windows-test-set`, `ci-affected-tests`,
`cold-spawn-warmup`, `test-home-guard`, `repo-hygiene`, `structure-ssot`). `gates` has what needs minutes:
all `.github/scripts/*.test.cjs` and Pages deployment contract suites, the full GUI build (`tsc -b && vite build`),
the storage-policy and api-usage tests, each in a Bun process and with a limit of its own, GUI tests (Stage 1
affected subset via `scripts/ci/affected-gui-tests.ts`; full `gui/tests` suite on Stage 2 `ci:train`/`ci:full`
and Stage 3 manual dispatches), and a hard PR-only scoped React Doctor check on GUI changes using
`gui/doctor.config.json`. Test shards use `gui`'s `build:bundle` (`vite build`) since `gates` already runs
`tsc -b`. tests/ci-workflows/ci-static-job.test.ts and tests/ci-workflows/ci-fast-stage1.test.ts pin both.

Steps that several jobs share are YAML anchors in `ci.yml`. The `ci` job runs
`scripts/ci/assert-requested-jobs.sh`, which knows for each event which jobs it asked for and verifies
every claimed PR slice reuse fail-closed via `scripts/ci/slice-reuse.mjs verify`.

While the repository variable `LIDGE_RUNNERS` is `on`, trusted non-bot runs (excluding Dependabot and
Renovate) of fast Stage 1 jobs (`static`, `gates`, `test changed`, `docs site build`) and the Linux jobs of
`rust-crates.yml` (`check`, `package`) use the self-hosted `lidge` pool for same-repository PRs and
`OWNER`/`MEMBER`/`COLLABORATOR` forks. External contributor fork PRs, Dependabot/Renovate PRs, and every run
while `LIDGE_RUNNERS` is off stay 100% on `ubuntu-latest`. PR slice reuse is stricter still: it rejects all
forks (including collaborator forks) and PRs authored or triggered by `dependabot*`, `renovate*`, or
`github-actions[bot]` (other same-repo automation bots can opt out with `ci:no-reuse`). Full Linux `test`
shards always run on `ubuntu-latest` so they never starve the 2-slot `lidge` pool. Docker, the credential
store, the global npm install, and both parity jobs also stay on disposable hosted runners.

The full Linux suite runs in four hosted `ubuntu-latest` shards (`test 1/4..4/4`), each with two workers,
batches of 24 files, 240-second batch deadlines, and a 45-minute job limit. Excluding the nine repo-wide
`tests/` guards from `TEST_FILE_SCOPE=general` (they run in `static`) keeps the four Linux shards mutually
independent for test-file edits (while `slice-reuse.mjs` hashes explicit cross-test readers with their
targets). The GUI tests in `gates` run four workers on `lidge` and one on hosted.

When a pull request is merged or closed, `.github/workflows/pr-close-cancel.yml` cancels its unfinished
`pull_request` runs. It never touches a manual run. A run whose name has no pull request number stays while
another open pull request has the same branch.

`test changed` runs the tests closest to the change (`scripts/ci/affected-tests.ts`). A test is one step
away when it imports a changed module, or names a changed file or its folder as data. Changed tests and the
ratchet and layout guards always run. Any change under `gui/src/`, including a deletion, also runs
tests/cli/cli-headless-parity.test.ts regardless of the budget because it scans that tree for endpoints.
Direct tests are added up to 1,200 recorded seconds and more distant
ones up to 600. The job summary counts what was deferred to the next batch run, and the log lists it. An
edge that neither an import nor a path in a test shows, such as a script that reads a changed file as data,
is not followed.

Labels control Stage 2 lanes and slice reuse on a pull request: `ci:train` (Stage 2 batched train: four
hosted Linux shards, full GUI suite, and automatic Windows shards when Windows-sensitive), `ci:full` (four
hosted Linux shards + full GUI suite for any path), `ci:windows`, `ci:macos`, and `ci:no-reuse` (opt-out
forcing 100% fresh execution). `scripts/ci/pull-request-labels.sh` reads all five from the API when the run
starts, because a re-run repeats the old event. An API error fails the run. A label starts no run by itself.
When any of the five changes, `.github/workflows/pr-ci-labels.yml` compares the time with the step that read
the labels and restarts the run if it had already read them.

On same-repository pull requests excluding `dependabot*`, `renovate*`, and `github-actions[bot]` (`ci.yml`
and `rust-crates.yml`), `scripts/ci/slice-reuse.mjs` hashes each slice's inputs (including lockfile/workflow/
harness foundation) and skips unchanged green jobs or individual shards in 0 seconds when a direct-execution
green witness exists on the same PR (tests/ci-workflows/ci-slice-reuse.test.ts pins eligibility,
Central-Directory ZIP parsing, redirect token stripping, and fail-closed verification). Slice reuse is
hardcoded off on all forks (including collaborator forks), `dependabot*`, `renovate*`, `github-actions[bot]`,
`dev` pushes, `workflow_dispatch`, `schedule`, `windows-full.yml`, `service-lifecycle.yml`, and `release.yml`
(other same-repo automation bots can opt out with `ci:no-reuse`). Stage 3 release evidence remains
100% fresh exact-head full execution. A fork run that waits for a maintainer's approval is never started by
label events. GitHub starts no run again that is older than 30 days or had 50 attempts (the check stops one
hour before the 30 days), and a run from before a change of the target branch would test the old target.
Then, and when an old run without a number in its name may belong to a second pull request with the same
branch, this check fails and asks for a new commit, so do not merge on the older green `ci`. A push in the
seconds of a restart can cancel the run of the new commit. The check then fails and names that commit, and
its run has to be started again by hand. The `ci` job reads the labels once more at the end and fails if
they are not the ones the run had read. No job condition reads the draft state: the readiness gate marks a
pull request ready with `GITHUB_TOKEN`, which starts no workflow, so a job skipped on a draft would never run.

A full `lane=all` dispatch from `dev` provides evidence for its exact source SHA; a PR green, with or without
labels, or a narrower dispatch is not full-platform evidence. After a batch of merges, maintainers run one
full dispatch on `dev` rather than one per PR.

The Windows shards of `lane=all` and `ci:windows` run the set in `scripts/ci/windows-test-set.ts`: tests that
name a Windows tool, permission helper or real path, the directories with Windows code, and core paths. The
release evidence policy pins that script and the count of eight shards. `gates` warns about each test that
leaves the set. tests/ci-workflows/ci-windows-test-set.test.ts requires the listed folders, the tests that
found real Windows failures and every test that selects Windows. It sets no minimum number of files, so
merging test files does not fail it, but a merged file that no rule matches leaves the set with a warning only.
`.github/workflows/windows-full.yml` runs the complete suite on Windows by hand. It is not release evidence
and blocks nothing. `.github/workflows/windows-files.yml` runs up to 20 named test files on one hosted
Windows runner, for any branch of this repository. It answers a narrow question before `ci:windows` and
counts neither for a merge nor for a release.

The manual `windows-native-claim` lane runs the instrumented native-main quota
provenance test on one hosted Windows runner, without starting the full matrix.
It is diagnostic evidence only: it cannot mark a commit green for release.

Two path groups sit outside the `ci` filter on purpose and get narrow jobs instead of the full matrix.
A change under `.github/actions/` runs `setup-action` on Linux for PRs and on Linux, Windows and macOS for full dispatch: it runs the
composite Bun setup and requires the installed runtime to equal the version `package.json`
declares. A change under `native/remote-workspace-helper/` runs `remote-helper` on the same three
runners on full dispatch and Linux for PRs: `cargo fmt` on Linux, then `cargo clippy -D warnings` and `cargo test` everywhere, where
the live confinement tests compile only on macOS and Windows. The first filter also lists `ci.yml`.
Both stay pull-request scope like `docs`, their outputs are validated before any job reads them, and the aggregate gate expects each job exactly when its filter output is `true`.
The job's Linux leg also checks `native/ocx-child/`, so its filter names that crate, the crates it
links (`native/ocx-acp/`, `native/ocx-core-wasm/`), `native/ocx-protocol/`, and the unified workspace manifest and lockfile (`native/Cargo.toml`, `native/Cargo.lock`).

`.github/workflows/rust-crates.yml` checks every other crate under `native/` with Rust 1.95: formatting,
`cargo clippy -D warnings` and `cargo test`, and the two WebAssembly builds of `ocx-core-wasm`. It starts on
every pull request, and `scripts/ci/rust-crates.ts` selects the crates inside the run, so the `rust crates`
check always reports a result. A crate is selected by its own files, by a crate it depends on by path and by
the test inputs listed in that script. New crates are found from the tracked manifests. The `goat2` crates,
a folder under `native/` with unchanged upstream sources, count as one family: a change in it checks each of
them, `ocx-acp`, `ocx-child` and `ocx-core-wasm`. The first job runs `bun run family:check` on every pull
request, which compares the folder with `family.lock` without the network, and compares a changed
`family.lock` with the upstream repository. On a manual run it also refuses a
pending patch that is older than the last stable release. `native/BUILDING.md` describes the folder. Pull requests run Linux. A manual run from `dev`
(`gh workflow run rust-crates.yml --ref dev`) checks every crate on Linux, macOS and Windows. Run it after a
batch that changed `native/`, because `lane=all` includes only its `netns parity` suites. It is not release evidence.

The selector also checks the configured Rust version and the Clippy policy for every owned
package on every run. Changes to the shared port rules and manual runs select both
`ci.yml` packages as well. The check script requires an active Rust compiler of at least 1.95.
See [the porting rules](../../native/BUILDING.md#porting-rust-code) for scope and exceptions.

A release is refused while its source carries a patch of `native/goat2` that was already pending when the
previous stable release came out. `scripts/family/release-gate.ts` decides that from the source commit and the
release tags below the version. The `preflight` job runs it before packaging and `publish` runs it again, with
the code of the workflow revision. `scripts/release.ts` makes the same check before it dispatches.
tests/ci-workflows/family-release-gate.test.ts covers it.

Before selecting crates on a pull request, the workflow runs the base commit's
`scripts/ci/check-oracle-protection.ts` against the base and the proposed merge. Changes under
`src/` or a native crate's immediate `src/` (except the harness) must land separately from edits,
deletions or renames of existing parity oracles or either parity checker. The protected paths under
`native/ocx-e2e` are the vectors, verifier, compare, cases, ledger, mutate, schema and coverage directories and the files
rules.json, ledger.json and frozen-areas.json. A port can add files, including cases that
supersede older ones. The check uses Git paths and statuses for these oracles and compares the
contents of the known differences list separately. It runs even when the engine
comparison is skipped. tests/ci-workflows/check-oracle-protection.test.ts exercises the workflow step.

If a pull request edits or moves the Rust workflow itself, the trusted PR gate applies the
same classifier from `dev` to GitHub's file statuses. An incomplete or stale file list fails
the gate because the omitted paths could include the workflow.

**Frozen parity areas.** The separate `scripts/ci/check-parity-moving-target.ts` CLI checks the
proposed merge against `native/ocx-e2e/frozen-areas.json` from the target tip. The v1 manifest
starts with an empty areas array. Each area has a unique id, a frozenAt commit (40 lowercase hex
digits), a phase such as 14a and nonempty tsPaths, rustPaths and casePaths lists. Patterns are
repository-relative under src, native/<crate>/src and native/ocx-e2e/cases respectively. A star
matches within a path component and a whole double-star component spans directories. Both manifests
must validate. Dropping an area or any listed pattern requires a separate change with no engine edits.

For each affected area, add a new case under its casePaths with a fresh id and a supported TS target.
The normal path also requires a changed Rust source under rustPaths and a supported Rust target.
A new rust-pending ledger entry can cover the added case by id through the end of its explicit UTC
expiry date. An existing exception cannot excuse a new change. The guard validates case, vector
and ledger schemas together, rejects conflicting IDs and resolves case file
references in the proposed Git tree. The engine comparison still owns execution and behavioral coverage.

Ordinary comments, erased types and exact moves of TypeScript files qualify for exemption only
when the parsed runtime structure and comment-free JavaScript agree. Parse errors, enums,
namespaces, decorators and side-effect imports forfeit the exemption, as do parameter properties.
Both ends of an exact move must stay inside the same frozen area. The guard checks both Git trees
for literal path references and computed script names in shell launchers. It also checks potential callers
in the module directories, their source ancestors and files that mention those directories.
Index modules, possible references and computed loads in those callers forfeit the exemption.
This includes entrypoint paths read through `Bun.main` or `process.argv[1]` and Bun and Node
process launches whose executable, module or argument list cannot be resolved. The guard checks
shell commands passed to `exec` and `execSync`, including named import aliases.
Even an unrelated wrapper that forwards a command can require evidence for moves
throughout its subtree. The guard cannot prove the behavior of arbitrary external launchers.

**CI integration.** The workflow currently runs only the oracle protection step of these two guards.
To run the freeze guard on every proposed merge, use an isolated checkout of the trusted first
parent with full Git history and the proposed merge available as a Git object. Install the frozen root and GUI dependencies
there (the GUI lockfile pins the TypeScript compiler API). Run from that trusted directory before
running any proposed code or local action. Pass both SHAs explicitly because HEAD there is the base.

```sh
bun scripts/ci/check-parity-moving-target.ts --base "$base_sha" --head "$merge_sha" --json
```

Exit 0 permits the PR, 1 reports missing parity evidence or a mixed removal, and 2 means the
comparison could not be made. Require success even if the engine comparison is skipped. A passing
report can still set `blocksPhaseExit`. The `blockers` list pairs each outstanding rust-pending
entry with its case and matching frozen areas. Expiry ends permission to use the exception.
The blocker remains until the pending entry is resolved.

Even an oracle-only change must preserve the area IDs and phases that an unresolved case blocks.
Narrowing a pattern is allowed if it still covers the case. The guard follows the trusted base's
first-parent history back to the start of the current uninterrupted rust-pending period for each
case ID. It retains the earliest phase for each matching area during that period. Removal or
relabeling fails the check and reports the original association, even on a same-commit comparison.
Shallow history cannot establish those associations. If no area covers the case's original
`covers.phase`, the check fails and also reports that phase with a null area. Resolving the last
pending entry ends that history for the case, so a later exception can start under a different policy.

When introducing the checker, keep the bootstrap PR free of
engine edits and enable the job once the trusted base contains the checker and manifest.
tests/ci-workflows/check-parity-moving-target.test.ts covers the decisions and the trust boundary.

The `native parity` job of the same workflow compares the TypeScript proxy with `ocx-host` over loopback. It
builds the host from the checked-out commit and runs `scripts/ci/native-parity.ts`: both self-checks of
`native/ocx-e2e`, its four negative controls, TypeScript against TypeScript and TypeScript against Rust. The
script reads the rows the harness writes and requires a pass for each of the twelve scenarios and the rejection
of each control. A row that is missing, repeated, skipped, stale or from another build fails, and the job summary
shows the state of every scenario and control. The job starts for a change of `ocx-host`, a crate it depends on, the harness or
the files the job itself uses, such as `package.json` (`selectsParity` in `scripts/ci/rust-crates.ts`), and for a manual run. Otherwise it is
skipped, and `rust crates` still reports. A change under `src/` alone does not start it, so a difference that such a change
causes appears in the next native change or manual run. It uses a hosted runner only, because it starts both engines.
The harness runs the engines in a network namespace that cannot reach the public network, and refuses to start
without one. Ubuntu's AppArmor keeps ordinary users from using such a namespace, so the job lifts that restriction on
its own machine first. It never passes `--allow-open-egress`, which is for developer machines without namespaces.
tests/ci-workflows/native-parity.test.ts and tests/ci-workflows/rust-crates-workflow.test.ts pin this.

**Network namespace suites.** The self-hosted pool refuses unprivileged user namespaces, and that isolation stays.
The suites under `tests/e2e-style/` that need a namespace therefore skip those cases there, and so they do on a
developer machine without namespaces. The `netns parity` job runs them where they cannot be skipped. It uses a hosted
runner only, installs Rust for the suite that builds `ocx-child`, requires `unshare`, `setpriv`, `ip` and `openssl`,
lifts Ubuntu's AppArmor restriction on that machine and runs `scripts/ci/netns-parity-e2e.ts`. The script
sets `OCX_REQUIRE_NETNS=1`, with which `tests/helpers/netns.ts` turns an unavailable namespace into a failure. It then reads the
JUnit report of each suite and fails for a skipped or todo case, for no executed case, for a report that is missing
or contradicts itself, and for a nonzero exit code. It sets `CI=true`, with which Bun refuses `test.only`. A suite that does not use the helper is held to the same report.

The script finds a suite in that folder by its source text. The file has to contain one of the words `unshare`,
`namespaceGate`, `namespaceCommand`, `namespaceUnavailableReason`, `requireNamespace` or `isInNamespace` (`NAMESPACE_USE` in the
script). Such a suite needs no edit there. One that reaches a namespace only through another module or program is not found, so
check that a new suite appears in the job summary. The script requires the home swap, runner, simulator, ACP and link suites.
The discovery test also checks for tests/e2e-style/parity-pool-d12.test.ts, which runs nine real-process
cases and five controls. The test simulating a denied namespace lives in tests/ci-workflows/parity-pool-netns.test.ts.
A suite that starts a child `bun test` writes the child's report to `OCX_NETNS_REPORT_DIR`, where its cases are
counted too, as `parity-harness-home-swap.test.ts` does. A case in such a suite may not be skipped on hosted Ubuntu for any reason.
`rust-crates.yml` starts the job for a change of `src/`, `ocx-child` or a crate it links, the harness, the suites, their helpers and fixtures or `scripts/`
(`selectsNetnsParity`), and `rust crates` requires it. `ci.yml` has the same job for manual runs, where `ci` and the release evidence
require it. The evidence policy pins the script and the helper. It does not pin the suites, because each change of one would then need a
policy entry. Review and the test case roster cover those. tests/ci-workflows/netns-parity-e2e.test.ts covers the script, the failure and the clean skip.

The twelve Responses cases in `native/ocx-e2e/cases/responses/` supply the requests, scripts and
per-engine expectations. The verifier runs the built-in `native/ocx-e2e/sim/` listener in its own
process and orders the client's observed deltas and gate releases on a shared monotonic timeline.
Each engine starts with a fresh home per case. CI uses the R aliases and the exact registry below.
Local TS/Rust comparisons can also supply a ledger of approved wording differences. The verifier
rejects expired or unused approvals. See [Responses parity cases](../../native/BUILDING.md#responses-parity-cases).

**Checks of the comparator itself.** `native/ocx-e2e/mutate/` breaks things on purpose and requires the comparator to
notice. `trace.ts` takes two recordings of one engine, changes the second in one place at a time (values, keys, events,
order, number spelling) and requires a report at that place. It derives the changes from the recording and fails when no
change of a value is aimed at a compared one, or when a rule of `rules.json` covers a changed place. A rule for a new place
fails as well until the list in `trace.ts` names it too. Rules for dashboard reads and stored state are exempt from that.
The four negative controls are named mutations of this kind. `live.ts` runs the real TypeScript engine between two
loopback relays, which drop, repeat or hold back data, repeat a request, or keep or delay the end of a canceled one. Other
faults leave a child process or a file behind. The trace of each run goes through the normal recording steps. Each fault must
produce its own mismatches and no others, and the same run with idle relays must equal a run without relays.
tests/e2e-style/parity-harness-live-faults.test.ts runs a part of the faults where a network namespace is available, and
fails without one when `OCX_REQUIRE_NETNS=1` is set. The self-check of the verifier runs all of them
(`bun native/ocx-e2e/mutate/run-live.ts`).

A trace also records what the engine left behind: an unclean shutdown, open upstream connections and the files below its
temporary homes. Two runs of one engine must leave the same files, except for the price list that the TypeScript engine
downloads in the background.

Outputs are compared in full, apart from the run-specific values in `native/ocx-e2e/rules.json`. What `ocx-host` still does
differently is listed in `native/ocx-e2e/known-differences.json` by scenario and fingerprint, in groups with a reason, an
owner and an expiry of at most 90 days. The comparison with Rust fails on a difference that is not listed, on a listed one
that no longer occurs and on an expired group. The job summary counts the listed ones. The file is outside the protected
oracle paths, so that a pull request which fixes the engine can remove its lines. It can do nothing else there:
`check-oracle-protection.ts` compares the list at both commits and rejects an engine change that adds or changes a line
or a group. The trusted PR gate sees only file names, so it rejects any edit of the list next to an engine change. Two TypeScript runs may not differ at all.
A change under `src/` can make lines stale or add new ones, so start the workflow by hand from `dev` after a batch of such changes.

Three more groups of cases start real child processes below one proxy and are run as Bun tests instead:
`cases/pool/` (Antigravity account pool), `cases/acp/` (Grok, Vibe, Codex app-server, Claude Code and Muse) and `cases/link/`
(a Home and the compiled `ocx-child`, against the rows of `tests/fixtures/link/ocx-child-conformance.json`). The last two
skip where no network namespace is available, unless `OCX_REQUIRE_NETNS=1` is set. Then
they fail. tests/e2e-style/parity-link-child.test.ts builds `ocx-child`
with Cargo first and never uses an older binary. A missing Cargo counts like a missing namespace. The harness's supervisor collects ended orphans while the main process runs
(tests/e2e-style/parity-harness-orphans.test.ts), so an engine that waits for a process group sees it end.

The npm package contains the source of `ocx-child` and the remote-workspace helper alongside the unified
`native/Cargo.toml`, `native/Cargo.lock`, and the minimal workspace member manifests and sources Cargo needs to
resolve them. The `packaged rust sources` job of the same workflow runs tests/ci-workflows/package-native-sources.test.ts for any change under
`native/`: Cargo has to resolve and compile both crates offline from the packed files alone. A new path
dependency, declared target or included file of a packaged crate therefore needs an entry in the `files` list
of `package.json`. Outside that job the test does not compile.

The macOS suite has four duration-weighted shards (`macos N/4`, `TEST_SHARD=N/4`), each capped
at 45 minutes. With the widget/bundle job, `lane=all` requests at least five macOS jobs for five
runner slots; a `ci.yml` change also selects the setup-action macOS leg. The unsharded `macos
control` runs only on a `lane=macos-control` dispatch: on `lane=all` it repeated the suite the
four shards had already passed on the same commit, on one worker, for 50 to 60 minutes, and
every release waited for it. Release evidence (`.github/scripts/release-evidence.cjs`) therefore
does not require it.

`.github/scripts/release-evidence-policy.json` has one approved entry per line. A `ci` entry pins the blob
IDs of the workflow and its helpers and states the job shape they produce with `linuxShards`,
`macosShards`, `windowsShards` and `jobSet`, the number of a job list in `release-evidence.cjs`. A published
list never changes. In set 3 `changes`, `static` and `gates` took over four former jobs. Set 4, the current one, adds `netns parity`. A run
qualifies only with exactly the shards and at least the jobs of the first entry its commit matches. An
older entry without a field means 5 Linux, 4 macOS and 11 Windows shards and job set 1. An invalid value
stops the lookup. After a reviewed change to a pinned file,
`node .github/scripts/append-release-evidence-policy.cjs ci` appends an entry. Arguments such as
`linuxShards=4`, `jobSet=2` or `+scripts/ci/new-helper.sh` change its shape or pins. Existing entries
stay, because published commits are verified against them. `policy-check` and the evidence tests reject
another format, a partly stated shape, an entry that an earlier one hides and a pin dropped while its file
exists. tests/ci-workflows/ci-scope-reduction.test.ts requires every job in `ci.yml` to be evidence or a
named exception.

Widget/bundle waits for `static` and `gates`, so the requests need not overlap and a queue is possible rather
than guaranteed. The fourth shard adds setup overhead while dividing the same suite.

A shard runs every batch and then repeats a batch with an ordinary test failure once, with the same
files, order and settings. If the repeat passes, the shard is green and each file that failed is
reported as flaky in the job summary and as an annotation. The whole batch is repeated because a file
that fails only after its neighbours would pass alone. At most three batches are repeated, only when
Bun's JUnit report accounts for every file (`scripts/ci/batch-failures.ts`), and only while
`BUN_TEST_SHARD_LIMIT_SECONDS` leaves time. A process timeout and a Bun crash are never repeated.
Linux, Windows, macOS shards and macOS control use `scripts/ci/run-bun-test-batches.sh`, but
each lane owns its measured process shape: Linux is described above;
Windows uses six files and 480 seconds. macOS control uses twelve files, 300 seconds and one
worker across an unsharded 1/1 selection. macOS selects all test families and Windows those in its set, while Linux
leaves the storage-policy and api-usage families to `gates`. The Windows step disables the
user-scoped test-run queue with `OCX_TEST_NO_QUEUE=1`: the batches already run sequentially in one
dedicated job, and queueing a new batch behind a surviving process from the preceding batch spends
the process timeout without executing tests. The per-process home isolation and live-home/service
manager guards remain active because the preload installs them before the lock boundary.
Test teardown follows the [sandbox cleanup contract](test-sandbox-cleanup.md).
`tests/preload.ts` resolves cleanup dependencies after home/lock admission and before test cases; teardown awaits native-main startup releases and config hardening, then the sandbox's registered ACL child reaps before removing that root. Its synchronous exit fallback leaves an undrained root for ownership-checked stale recovery instead of blocking child cleanup with removal retries. tests/ci-workflows/test-sandbox-cleanup.test.ts pins that ordering with a delayed reap.
`tests/helpers/test-sandbox-cleanup.ts` exposes case-scoped lifecycle ownership: cancellation starts listener stops while owned asynchronous work settles, and repeated close/stop calls share one promise. After teardown starts, only the lifecycle's own abort reason is absorbed; any other error, including a foreign AbortError, still fails its case. Callers settle that lifecycle before draining producers/reaps and restoring or removing a home. The helper does not replace fixture-specific cleanup or claim OS ACL coverage for synthetic tests.
Shard membership follows recorded duration: `scripts/ci/test-durations.tsv` weighs each file on
Linux and macOS and `scripts/ci/test-durations.windows.tsv` on Windows (selected by `RUNNER_OS`;
`BUN_TEST_DURATIONS_FILE` overrides both), because Windows per-file cost is not a constant multiple
of the other two and one table cannot balance all three (#6982). The heaviest file goes to the
least-loaded shard, and a file without a row weighs the table's
median, so an empty table reproduces sorted round-robin exactly. Every shard computes the whole
assignment and refuses to run unless it covers every selected file once. A batch also closes
before its predicted duration passes half the process timeout, which only adds process
boundaries. `scripts/ci/test-durations.ts refresh` regenerates each table from its own platforms'
hosted job logs (`--table` selects the Windows table). It ignores a batch with several workers, whose log does
not show when a file started, so the shared table comes from macOS and hosted Linux shards.
A process timeout and a Bun runtime crash each fail their job on the first occurrence. The batch
runner still sweeps such a batch one file per process while the job limit leaves time, but only to
attribute a failure the shard has already taken (tests/ci-workflows/ci-crash-disposition.test.ts). The aggregate `ci` gate derives, from the event and the `changes` outputs, which
jobs this run actually requested, then requires `success` from every one of them and `skipped`
from every job the event did not request — so a job that was requested and never started can no
longer report as a deliberate skip. Whenever Windows is requested the gate additionally reads the
run's own job list through the Actions API and requires eight concrete successful `windows N/8`
results, because a matrix rollup can report `success` when one matrix leg is skipped. A
release that requires Windows proof still dispatches it for the exact publish SHA.
Test sandboxes keep the runner's `LOCALAPPDATA`, so Windows PowerShell 5.1 children reuse the
image's warm module-analysis cache. Replacing it with a freshly built seed made every child
re-analyze modules and timed out seven shards on the first run of #6670.
Local `scripts/test.ts` runs default to CI parity and the committed durations. Without a caller
`--parallel`, `defaultTestParallelism` uses half of the logical CPUs, capped at 12 and at one
worker per 4 GiB of memory, with a minimum of four. CI retains four workers. Without a caller `--timeout`, each local test gets the 60-second
timeout every CI lane passes, instead of Bun's 5 seconds. Without a caller `--timings`,
`writeDefaultTestTimings` writes the platform's durations table as a Bun timings file in a
temporary directory that the run removes, so `--parallel` starts the slowest files first and
`--shard` balances by time. A test file without a row weighs the table's median, as in the CI
shard balancer, instead of starting last. tests/ci-workflows/test-runner.test.ts pins these defaults.

`scripts/test.ts` pins the default `BUN_RUNTIME_TRANSPILER_CACHE_PATH` beneath its exclusively
created test root, in a `bun-transpiler-cache` directory (mode 0700 on POSIX). Cached JavaScript is
executable input, so the runner never adopts, repairs, migrates or deletes the old fixed host-TEMP
cache. Nested sandboxes and fixture children inherit the owning environment's cache even when
HOME changes; only that owner's cleanup removes it. Separate environments and CI batches start
with separate caches. This gives up automatic cross-batch reuse: cold Windows startup coverage
must be evaluated without raising test deadlines or weakening assertions. An explicit override,
including "" or "0" to disable caching, is preserved and remains the operator's protected-path
responsibility. tests/ci-workflows/test-runner.test.ts covers isolation, legacy-path refusal,
cleanup ownership, overrides and actual Bun children with different homes.
The published launcher (`bin/ocx.mjs`) starts the bundled Bun, which is not the test-runner Bun.
Bun keys `.pile` entries by source hash and deletes an entry written in another release's format,
so the two versions sharing one cache evict each other on every start, and each launcher child
loaded its CLI graph cold (a 15 s Windows `spawnSync` timeout in run 38697651428). The launcher
therefore passes its child a `bun-<version>` leaf appended beneath the configured cache
(`src/lib/bun-transpiler-cache-scope.mjs`); tests/cli/bun-transpiler-cache-scope.test.ts
covers it.
Server children started on the bundled runtime from a different Bun (startup-health probe,
dashboard startup install, Windows tray) get the same scope through `durableBunChildEnv` in
`src/lib/bun-runtime.ts`. Scoping never leaves the configured path: when the path's own leaf is
already `bun-<version>` of the runtime being started it is kept unchanged, and a changed version
nests one more `bun-<version>` level beneath it.
Startup ACL reads use .NET, never module-autoloaded `Get-Acl`/`Set-Acl`
(tests/ci-workflows/ci-review-lanes.test.ts scans `src/`).
Local `bun run typecheck` uses the installed Bun runtime's native checker with the root
`tsconfig.json`, strict options and `src/` scope. `--no-script` prevents a future package `check`
script from replacing type checking, and the command emits no files. `bun run typecheck:tsc`
retains the installed TypeScript compiler for comparison and fallback. CI and release preflight
invoke `tsc` directly; GUI build checks and the separate `testRunnerBun` pin keep their own roles.
The `prepublishOnly` hook runs `typecheck:tsc` after `audit:high` and before `build:gui`,
stopping on either audit or compiler failure.
tests/ci-workflows/ci-gui-typecheck-gate.test.ts exercises both package commands against the root
compiler options, including strict failures in unimported source files and a conflicting `check` script,
and runs the publish hook with safe audit/build recorders to verify compiler selection and fail-fast order.
Across the jobs, the workflow runs:

```bash
bun install --frozen-lockfile
bun x tsc --noEmit
bun test --isolate tests
bun run privacy:scan
bun build scripts/release.ts --target=bun --outdir=.tmp/ci-release-script-check
cd gui && bun install --frozen-lockfile && bun run lint && bun run build
bun run src/cli/index.ts help
```

and the Node-only global-install smoke path:

```bash
npm install
npm run build:gui
npm pack --json > pack.json
npm install -g ./bitkyc08-opencodex-*.tgz
ocx help
```

The scoped docs job builds the site. CI does not run coverage or perform remote Ubuntu/RDP smoke tests.
Those stay outside the default gate until a concrete regression justifies the extra runtime.

The manual Release workflow selects a source with qualifying full `dev` dispatch evidence and
uses a separately identified trusted workflow revision. Publication remains held. History
reconciliation and the attested resume follow the [release workflow](docs-and-release.md#release-workflow).
Review of the legacy history mapping, security review, actual dry-run evidence and cutover settings
remain open; a CI run alone does not authorize publication.

The shared Responses path follows the [bounded multipart recovery contract](../subagents.md#multipart-encrypted-task-recovery); credential admission and retry policy remain unchanged.
