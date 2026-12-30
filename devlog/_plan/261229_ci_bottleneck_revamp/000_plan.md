# OpenCodex CI Bottleneck Revamp (3-Stage Policy + Incremental Slice Reuse + Fast Stage 1)

Owner-authorized (JUN, 2026-12-29) revamp of OpenCodex's CI architecture (`ci.yml`, `rust-crates.yml`, `pr-gates.yml`, CI helpers, and maintainer policy docs) to eliminate 2-slot `lidge` pool starvation, cut Stage 1 PR feedback to 2–5 minutes, and skip untouched green jobs/shards in 0 seconds on iterative PR pushes without weakening Stage 3 release evidence.

## Measured Local Baseline vs After (`cc-09`, 4 vCPU / 15 GiB RAM, Bun 1.5.0)

| Check / Surface | Before (Measured) | After (Measured / Design) | Mechanism |
|---|---:|---:|---|
| `privacy:scan` (17,161 files / 212 MB) | 5,043 ms | **1,891 ms (2.7x faster)** | Sound substring pre-filters before backtracking regexes |
| `check:state-registry` (3,495 `src/` files) | 1,999 ms | **1,552 ms (1.3x faster)** | Sound escape-aware extension pre-filter before string-literal lexer |
| `check:test-roster` (4,364 test files) | 3,367 ms | **3,390 ms** (overlapped in Track B) | Cached default `RUNNER` regexes; hidden behind Track A |
| `affected-tests.ts --base HEAD~1` | 3,861 ms | **3,806 ms** | Lazy comment stripping on raw-token-matching test files |
| `affected-gui-tests.ts --base HEAD~1` | N/A (ran all 511 files every PR) | **695 ms** selection | Reverse import + `import type` + data graph over `gui/` + `src/` |
| `static` job checks (all 12 checks incl. `gui` lint + `state-registry`) | ~30.0 s serial (+~8 s step overhead) | **21.0 s** wall-clock (2-track concurrent) | Track A (1 compiler at a time) + Track B (scanners) via `run-static-checks.ts` |
| `gui` build (`tsc -b` + `vite build`) | 24.1 s + 4.8 s = 28.9 s (repeated in every shard!) | 28.9 s in `gates` only; **2.3 s** `build:bundle` (**12.6x**) in test shards | `gui/tsconfig*.json` all set `"noEmit": true` |
| `gates` GUI tests (511 files, 4w / 1w) | 95.3 s (4w) / ~240–300 s (1w) on every PR | **0 s – 20 s** on Stage 1 PRs (affected only); full on Stage 2/3 | `scripts/ci/affected-gui-tests.ts` reverse graph over `gui/` + `src/` |
| Full Linux `test` shards | 2 shards on `lidge` (25–40 min, **100% pool starved**) | 4 shards on `ubuntu-latest` (`--parallel=2`, ~15–18 min, **0% `lidge` starved**) | Dedicate 2 `lidge` runners to fast Stage 1 + Rust crate checks |
| Fix 1 failing test on `ci:train`/`ci:full` PR | Re-runs 100% of jobs/shards (25–40+ min) | Re-runs only `static` (~30 s) + 1/4 shard (~15 min); **3/4 shards + `gates` + smokes + `netns-parity` skip in 0 s** | PR-scoped incremental slice reuse (`scripts/ci/slice-reuse.mjs`) |
| Stage 3 (`dev lane=all`, `service-lifecycle.yml`, `windows-full.yml`, `release.yml`) | 100% fresh full execution | **100% fresh full execution (ZERO reuse)** | Reuse hardcoded OFF outside `pull_request` |

## Architecture (3 Parts)

### 1. PR-Scoped Incremental Slice Reuse (`scripts/ci/slice-reuse.mjs`)
- Pure zero-dependency Node ESM script runnable in `changes` and `ci` / `rust-crates` aggregate jobs with zero Bun setup overhead.
- **Eligibility (fail-open in `plan`, fail-closed in `verify`):**
  - Strictly `EVENT_NAME === "pull_request"` only. Never active on `push`, `workflow_dispatch`, `schedule`, `windows-full.yml`, `service-lifecycle.yml`, or `release.yml`.
  - Strictly same-repository PRs (`head.repo.id === base.repo.id && head.repo.full_name === GITHUB_REPOSITORY`). External and collaborator forks never reuse.
  - Excludes Dependabot / Renovate (`dependabot[bot]`, `dependabot-preview[bot]`, `renovate[bot]`, actor or PR author).
  - Opt-out via `ci:no-reuse` label forces 100% fresh execution.
- **Deterministic Slice Hashing:**
  - Uses `git ls-tree -r -z HEAD` (~24 ms) to hash `(mode, blob_sha, path)` tuples.
  - Every slice hash pins the global CI/toolchain/lockfile foundation (workflow file, `.github/actions/setup-project-bun/**`, `package.json`, `bun.lock`, `bunfig.toml`, `tsconfig.json`, `scripts/ci/**`, `scripts/test*.ts`, `scripts/lib/test-runner-bun.ts`, `scripts/git-repository-env.ts`) plus its complete conservative input closure.
  - For Linux `test` shards (`1/4..4/4`), the nine fast repo-wide `tests/`-content-scanning guard files (`test-layout.test.ts`, `file-size-ratchet.test.ts`, `fixture-dir-uniqueness.test.ts`, `ci-windows-test-set.test.ts`, `ci-affected-tests.test.ts`, `cold-spawn-warmup.test.ts`, `test-home-guard.test.ts`, `repo-hygiene.test.ts`, `structure-ssot.test.ts`) run in `static` on every CI-scoped run and are excluded from `TEST_FILE_SCOPE=general` (kept in `all`/`windows` for macOS/Windows). Thus all 4 Linux shards are mutually independent for test-file edits. Any shard that contains a `tests/`-content scanner (e.g., on macOS/Windows) automatically includes all `tests/**` blobs in its hash.
- **Direct-Witness Verification (Zero Transitive Trust):**
  - `changes` uploads `.tmp/ci-slice-manifest.json` as an immutable run-scoped artifact (`ci-slice-manifest-v1-a<attempt>` / `rust-crates-slice-manifest-v1-a<attempt>`, 7-day retention).
  - `plan` inspects up to 10 most recent completed `pull_request` runs for the same PR number, head branch, and repository ID. A slice is marked `reused` ONLY when a prior run's `changes` job succeeded, its matching job directly executed with `status === "completed" && conclusion === "success"`, AND its run-scoped artifact manifest verifies schema, repo/PR/run/headSHA binding, and exact SHA-256 slice hash.
  - Any API/network/parse/zip error in `plan` fails open (runs the slice freshly).
  - `verify` in the aggregate `ci` and `rust-crates` jobs fails closed: refuses any reuse outside `pull_request`, re-verifies every reused witness live against GitHub Actions API, and verifies matrix shard completeness (`fresh_succeeded_shards U verified_reused_shards === {1..N}`).

### 2. Stage 1 Fast CI Acceleration + Runner/Shard Optimization
- Optimize `scripts/privacy-scan.ts`, `scripts/check-state-registry.ts`, `scripts/lib/test-cases.ts`, and `scripts/ci/affected-tests.ts`.
- Add `scripts/ci/run-static-checks.ts` running Track A (4 read-only typechecks) and Track B (privacy, structure, arch, test-roster, i18n, skill-surface, state-registry, gui lint) concurrently without short-circuiting.
- Add `scripts/ci/affected-gui-tests.ts` for Stage 1 PRs in `gates`, while Stage 2 (`ci:train`, `ci:full`) and Stage 3 (`workflow_dispatch`) run all 511 GUI tests (keeping the dedicated `GUI build`, `Test storage policy API`, and `Test api usage API` step structure pinned by `tests/ci-workflows/ci-static-job.test.ts`).
- Add `"build:bundle": "vite build"` to `gui/package.json` for test shards (keeping full `tsc -b && vite build` in `gates`).
- Route `test` (`1/4..4/4`) to hosted `ubuntu-latest` (`BUN_TEST_PARALLEL=2`, `BUN_TEST_BATCH_SIZE=24`, `BUN_TEST_BATCH_TIMEOUT_SECONDS=240`), keeping the 2 `lidge` runners dedicated to fast Stage 1 jobs (`static`, `gates`, `test-changed`, `docs-site-build`) and cached Rust crate builds (`rust-crates.yml` `check`/`package`).
- Exclude Dependabot and Renovate explicitly from every `lidge` `runs-on` expression.

### 3. 3-Stage Batch / Train Merge Policy (`ci:train`)
- **Stage 1 (default PR):** Fast `static` + `gates` (affected GUI tests) + `test changed` + narrow area smokes + incremental slice reuse (target 2–5 min).
- **Stage 2 (`ci:train` label):** Full Linux shards (`test 1/4..4/4`), full `gates` (all 511 GUI tests), automatic `platform-windows` (`windows 1/8..8/8`) when Windows-sensitive, plus incremental slice reuse across fix commits.
- **Stage 3 (`dev lane=all`, `service-lifecycle.yml`, `windows-full.yml`, `rust-crates.yml`):** 100% fresh exact-head full execution, zero reuse, pinned in `.github/scripts/release-evidence-policy.json` (`linuxShards=4`, `jobSet=4`).
- Labels (`ci:full`, `ci:train`, `ci:windows`, `ci:macos`, `ci:no-reuse`) wired across `pr-gates.yml`, `.github/scripts/pr-ci-labels.cjs`, `scripts/ci/pull-request-labels.sh`, `scripts/ci/select-test-lane.sh`, `scripts/ci/assert-requested-jobs.sh`.
- Sync `AGENTS.md`, `MAINTAINERS.md`, `structure/ops/cross-platform-ci.md`, `structure/ops/docs-and-release.md`, `.github/scripts/release-evidence-policy.json`, and `scripts/arch/test-behavior-roster.txt`. (Note: `scripts/test-layout/layout.json` and `tests/fixtures/test-layout-expected*.json` were retired in favor of `tests/test-layout.test.ts`.)

## 4-Layer Wiring & Safety Checklist

1. **Trigger & Trust Boundary Layer:** No `push` triggers; `pull_request` stays bare `types: [opened, reopened, synchronize]`; `pr-gates.yml` stays `pull_request_target` on default branch with least-privilege job caps; `changes` and `ci` stay read-only (`contents: read`, `actions: read`, `pull-requests: read`); external forks and Dependabot stay 100% on hosted runners and never enter reuse.
2. **Planning & Hashing Layer:** `slice-reuse.mjs plan` fail-open on all errors; global foundation pinned in every slice; repo-wide `tests/` content scanners explicitly accounted for; direct-witness only (no transitive reuse); bounded ZIP decompression (2 MiB cap, zero external shell tools).
3. **Execution & Aggregation Layer:** Dynamic `test_shards`/`windows_shards`/`macos_shards` matrices skip reused shards with 0 runner allocation; `workflow_dispatch` / `schedule` hard-disable reuse and always expand full matrices; `assert-requested-jobs.sh` + `slice-reuse.mjs verify` fail closed on any unverified skip or missing shard leg.
4. **Release Evidence & Policy Layer:** `release-evidence.cjs` unchanged; `.github/scripts/release-evidence-policy.json` appends one approved `ci` line (`linuxShards=4`, `jobSet=4`, pinning all new CI helper scripts); all third-party `uses:` remain full 40-char commit SHAs; all file-size ratchets, `structure:check`, `privacy:scan`, `check:arch`, `check:test-roster`, and `tests/ci-workflows/*` pass fresh.
