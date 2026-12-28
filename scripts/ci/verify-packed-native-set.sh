#!/usr/bin/env bash
# Check the native set inside the npm tarball, for verify-release in release.yml.
#
# Lifecycle scripts of the candidate run between writing the manifest and packing, so what was packed
# is checked again, against the digest that the generator reported before those scripts ran. Nothing from
# the tarball is executed.
#
# Usage: verify-packed-native-set.sh <package.tgz>
# Environment: RELEASE_VERSION, SOURCE_SHA, NATIVE_SET_SHA256, RUNNER_TEMP (required).
set -euo pipefail

tarball="${1:?usage: verify-packed-native-set.sh <package.tgz>}"
: "${RELEASE_VERSION:?RELEASE_VERSION is required}"
: "${SOURCE_SHA:?SOURCE_SHA is required}"
: "${NATIVE_SET_SHA256:?NATIVE_SET_SHA256 is required}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

unpacked="$(mktemp -d "$RUNNER_TEMP/packed-native-set.XXXXXX")"
trap 'rm -rf -- "$unpacked"' EXIT
tar -xzf "$tarball" -C "$unpacked" package/native
bun "$repo_root/scripts/generate-native-set.ts" verify --root "$unpacked/package" \
  --version "$RELEASE_VERSION" --commit "$SOURCE_SHA" --manifest-sha256 "$NATIVE_SET_SHA256"
