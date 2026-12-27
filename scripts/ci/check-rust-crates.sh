#!/usr/bin/env bash
# Format, lint and test the crates named in RUST_CRATES (directories separated by spaces).
#
# scripts/ci/rust-crates.ts writes the list and .github/workflows/rust-crates.yml passes it on. Every crate
# is checked even after one fails, and so is every test target, so a run reports all failures. Formatting
# does not depend on the platform and runs on Linux only.
set -euo pipefail

: "${RUST_CRATES:?RUST_CRATES is required}"
# Use the checked compiler for every Cargo call, including when a local
# Cargo config sets build.rustc. Keep RUSTC_WRAPPER and rustup selection intact.
export RUSTC="${RUSTC:-${CARGO_BUILD_RUSTC:-rustc}}"
compiler="$("$RUSTC" --version)"
if [[ ! "$compiler" =~ ^rustc[[:space:]]+([1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)([[:space:]]|$) ]] ||
   (( BASH_REMATCH[1] == 1 && BASH_REMATCH[2] < 95 )); then
  echo '::error::Rust crate checks require rustc >= 1.95' >&2
  exit 1
fi

failures=0

check() {
  printf '::group::%s\n' "$*"
  local status=0
  "$@" || status=$?
  printf '::endgroup::\n'
  if [ "$status" -ne 0 ]; then
    printf '::error::exit %s: %s\n' "$status" "$*"
    failures=$((failures + 1))
  fi
}

for crate in $RUST_CRATES; do
  manifest="$crate/Cargo.toml"
  if [ ! -f "$manifest" ]; then
    printf '::error::no manifest at %s\n' "$manifest"
    exit 1
  fi
  if [ "${RUNNER_OS:-Linux}" = Linux ]; then
    check cargo fmt --manifest-path "$manifest" --check
  fi
  check cargo clippy --locked --manifest-path "$manifest" --all-targets -- -D warnings
  check cargo test --locked --no-fail-fast --manifest-path "$manifest"
done

if [ "$failures" -ne 0 ]; then
  printf '%s Rust check(s) failed\n' "$failures"
  exit 1
fi
