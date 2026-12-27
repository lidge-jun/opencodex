# Rust builds across worktrees

The desktop shell, ocx-child and remote-workspace-helper have separate Cargo
roots. Keep their lockfiles and release profiles independent. Each dev profile
turns off debug info and incremental compilation. Tests inherit dev. This avoids
per-worktree incremental state and large macOS debug bundles, at the cost of
source locations in backtraces and potentially slower repeated edits to a crate.
For one debugging session set CARGO_PROFILE_DEV_DEBUG=1 in that process only.
Do not export it globally. Apply the same defaults at the workspace root if
new engine crates eventually share one.

## Before a heavy local build

From the checkout root, run:

    bun scripts/rust-preflight.mjs

Pass an existing directory as the last argument to check another volume (for
example an external cache). The check reads available blocks, not total capacity.
Below 40 GiB or on an unreadable volume it exits nonzero: stop, report the
shortfall and wait for the owner. From 40 to under 80 GiB it warns: finish active
jobs before adding another. Recheck before each large build. This is a manual
preflight, not a reservation or a Cargo hook. It never deletes anything.

## Shared compiler cache, separate outputs

- Use the default target directory in each worktree. A single CARGO_TARGET_DIR
  serializes concurrent Cargo jobs. Reuse one review checkout per machine;
  don't generate a fresh target for every review. Avoid whole-tree cleans.
- kache is optional. On a managed builder, the owner can merge the settings in
  [kache.example.toml](kache.example.toml) into the existing kache 2.4.x config.
  Start with one 30 GiB store per machine, not per repo. The recovery and cleanup
  settings affect other projects too. Review them with the owner before applying.
  Do not overwrite a different wrapper or set CARGO_INCREMENTAL=1.
- With kache and kache-engine installed, the owner can select kache in the
  existing user Cargo config under [build] with `rustc-wrapper = "kache"`.
- Run `kache daemon status`, `kache config list` and `kache stats`
  before and after a warm build; verify the wrapper actually receives builds.
  On filesystems with cloned extents, summed directory sizes can count the same
  blocks twice. Compare volume free space, cache size, hit rate and bytes written
  separately. Disk footprint alone is not a measure of SSD wear.
- Investigate above 15 GiB per active checkout, 20 GiB for review or 30 GiB for
  integration (combined target directories). These are starting budgets, not
  quotas. Reuse outputs until work lands. At handoff, check for uncommitted work,
  stop local jobs and remove only the finished worktree through its owner.
  Never purge another checkout or a shared cache to pass preflight.

CI and contributor builds must work without kache. No project config should
force a wrapper, change release stripping or silently install tools.

## What CI runs

`.github/workflows/rust-crates.yml` formats, lints and tests the crates a pull
request reaches, on Linux with Rust 1.95. To run the same checks here:

    RUSTUP_TOOLCHAIN=1.95 RUST_CRATES="native/ocx-acp native/ocx-host" bash scripts/ci/check-rust-crates.sh

`ci.yml` checks ocx-child and the remote-workspace helper. See
[Cross-platform CI](../structure/ops/cross-platform-ci.md).
