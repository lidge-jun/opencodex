# ocx-child build identity, lifecycle-locked replant, release assets

Base: origin/dev eb46818f31 (post-#9470). Lane write scope: native/ocx-child/, src/link/, .github/workflows/release.yml,
release helper scripts for ocx-child assets, their tests and docs. src/update/ and src/service/ are out of scope.

## Problems observed

1. ocx-child reports only the protocol constant OCX_PROTOCOL_COMPAT_VERSION (2.98.0) from --version, /healthz,
   /readyz and status --json, so Children planted from different releases are indistinguishable.
2. #9470 left Home-driven replant as an owner action because no ocx-child command held its lifecycle lock across the
   link check, the swap and the restart; an identity sync could restart a busy relay; and no build could prove which
   bytes its running relay served from.
3. release.yml has no ocx-child job: no release ever published ocx-child-<triple> assets, and no npm package carried
   native/ocx-child/SHA256SUMS, so child-binary-cache-fill.mjs never had digests to trust (v2.100.18: 0 assets).

## Wiring (core -> contract -> CLI/UI -> defaults/docs)

| Layer | Change |
|---|---|
| core (Rust) | build_identity.rs: BUILD_VERSION from compile-time OCX_CHILD_BUILD_VERSION (fallback <crate>+source); RunningIdentity hashes the running image from one open fd (/proc/self/exe on Linux), records (dev,ino) / (len,mtime) to report exeReplaced |
| core (Rust) | relay.rs: relayInFlight counter for data-plane turns and link sockets; draining flag; shutdown honours x-ocx-child-shutdown-if-idle atomically (refuses 409 while a turn is in flight) |
| core (Rust) | replant.rs: ocx-child replant run from the staged build in the managed directory: verify own digest, take lifecycle lock (held to the end, non-inheritable), check link, guarded stop, swap (POSIX link old aside + rename staged; Windows rename aside with bounded retry), restart from the plant, prove running digest, roll back (Windows two-step) on failure |
| contract | /healthz + /readyz add buildVersion, binarySha256, exeReplaced, relayInFlight, features; version keeps 2.98.0. status --json adds build{} and proxy.{buildVersion,binarySha256,exeReplaced}. version --json. replant JSON schema ocx-child-replant/1 with exit codes 0/2/3/4/5/6/7/1 |
| CLI (Home) | src/link: ocx link update on an ephemeral Child (manual only) resolves the verified build for its triple, streams it to a staged sibling over SSH and runs replant; Home's own idle check gates it and is passed as --home-idle-attested for relays that predate shutdown-if-idle; outcome mapped to item results; observation records the running build |
| release | release.yml package-ocx-child matrix (5 targets, static musl on Linux) with OCX_CHILD_BUILD_VERSION=<release>; assembled SHA256SUMS feeds package-npm (native/ocx-child/SHA256SUMS in the tarball) and the verified release bundle (ocx-child-<triple> + .sha256); verify-release-assets expects them |
| docs | docs-site Remote Link page: replant via ocx link update, identity fields |

## Verification

RED first: native/ocx-child/tests/replant.rs (identity, replant ok / refuse / busy / rollback) and TS tests for the
runner and release contract. Gates: cargo test, cargo clippy --all-targets -D warnings, cargo fmt --check,
bun run typecheck, bun run test:changed, structure:check, privacy:scan.

## Known limits

- A relay older than this change cannot report activity; replant then needs Home's idle attestation or --ignore-activity.
- Windows ocx-child release binary is hashed but not Authenticode-signed in this change.


## A-gate round 1 amendments (Terra, FAIL -> revised)

1. Older relays (no "shutdown-if-idle" feature) cannot prove idleness: replant refuses them with reason
   activity-unknown unless the operator passes --ignore-activity. No Home idle attestation flag exists.
2. The plant is shared by every ocx-child home of the OS user. replant takes a plant-wide exclusive transaction lock
   (.ocx-child-replant.lock beside the plant) for its whole run, and after its own relay stopped it takes the plant
   in-use lock (.ocx-child-in-use.lock) exclusive without waiting: Busy means another home's relay serves from this
   binary, so it refuses (plant-in-use, exit 6) and restarts its own relay unchanged. The exclusive in-use lock is
   held across the swap (purge and new relays of other homes refuse meanwhile) and released just before the new
   relay starts (it takes the lock shared). A purge in that gap fails the new relay's start, which rolls back.
3. The Home's staging script verifies before executing: every managed path component is a real directory owned by
   the user and not group/world writable (fail closed, chmod failures fail), the staged file is created exclusively
   (noclobber) under umask 077, and its size and SHA-256 are checked before it is run. replant re-verifies its own
   image and its staged path and refuses anything outside the managed directory.
4. package.json files lists native/ocx-child/SHA256SUMS; publish cross-checks the tarball's manifest against the
   verified release receipt's ocx-child-* digests (one artifact feeds both).
5. On-demand acquisition: when no verified build is cached for the target, ocx link update fetches exactly that one
   asset from the release of the running version, verifies it against the packaged digest and caches it with the
   fill's own lock and publish rules (POSIX Homes; Windows Homes keep the owner action, as the fill does).
6. Windows: replant refuses on Windows (windows-unsupported) and Home keeps a Windows Child an owner action until real
   Windows process tests exist; rename-aside rollback design recorded for that follow-up.
7. up-to-date only when the running relay's binarySha256 equals the expected digest and exeReplaced is false;
   otherwise the relay restarts from the plant (outcome restarted). Regression test added.
8. release-pipeline contract tests updated: package-ocx-child artifact names, verify-release needs, exact asset set.


## A-gate round 2 amendments (Terra, FAIL; round cap reached, fixes go to the C gate)

9. Every plant mutation path joins one plant-wide protocol. The Home's plant script no longer renames over the plant:
   after verifying the staged file it runs it as `ocx-child install-plant --sha256 <hex>`, which takes the plant-wide
   transaction lock (.ocx-child-replant.lock), re-verifies its own image and renames itself into place. A staged
   build without install-plant fails closed. Native purge (purge_managed_executable) takes the transaction lock
   (blocking; after its own home's lifecycle lock, never another home's) before the non-blocking exclusive in-use
   lock. The purge script's fallback rm runs only when the binary did not answer with a purged field (older builds).
10. replant holds the transaction lock from before its first check to after verification or rollback, so purge and
   install-plant cannot run in the in-use handoff gap. Rollback takes the in-use lock exclusive again; if another
   home's relay already serves the new build, rollback leaves it in place and reports failed (rollback-plant-in-use).
11. The npm manifest / release bundle binding moves to verify-release (runs on dry runs): verify-release-assets.ts
   --ocx-child-manifest compares the manifest extracted from the npm tarball with the bundle's ocx-child-* bytes,
   with negative tests for tampered and missing manifests.

