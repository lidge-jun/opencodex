# Rust builds across worktrees

The desktop shell, the unified `native/` workspace (`ocx-protocol`, `ocx-core-wasm`, `ocx-acp`,
`ocx-child`, `ocx-host`, `remote-workspace-helper`), and `goat2/` have separate Cargo roots. Keep
their lockfiles and release profiles independent. Each dev profile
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

## Cross-worktree build lease

Use `scripts/with-build-lease.mjs` for Cargo builds, tests and clippy runs that may
compete with another checkout on the same machine:

    node scripts/with-build-lease.mjs -- cargo build --release --locked --manifest-path native/ocx-host/Cargo.toml
    bun scripts/with-build-lease.mjs -- cargo test --locked --manifest-path native/ocx-child/Cargo.toml

The wrapper acquires one real OS advisory lock before it runs the existing Rust
preflight, then forwards the wrapped command's standard streams, including
stdin, exit status and signals. `--preflight-dir DIR` selects the volume checked by
`scripts/rust-preflight.mjs`. The default is the current checkout.

The lock is shared by worktrees through the same user's cache on a machine. POSIX systems use
`$OCX_BUILD_LEASE_DIR` when set, otherwise
`$XDG_CACHE_HOME/opencodex/build-lease/` or `~/.cache/opencodex/build-lease/`.
Windows uses `%LOCALAPPDATA%\opencodex\build-lease\`. The lock file is
`build.lock` and the current holder record is `holder.json`. `OCX_BUILD_LEASE_DIR`
is useful for isolated tests and must point to an absolute directory.

Linux uses the system `flock` utility with a supervisor that closes the lock
descriptor in the command child. Other POSIX systems use the system Perl
`flock()` implementation when `flock` is unavailable, with the same supervisor
shape. Windows uses the system PowerShell `FileStream.Lock` implementation and
a Windows Job Object with kill-on-close for the command child. The wrapper
reports a missing platform primitive instead of falling back to a stale
lockfile protocol. The supervisor releases the lease when the command exits or
the holder is killed. Holder metadata is replaced atomically while the lease is
held and includes the worktree path, holder PID, command summary and ISO start
time. Metadata may remain after any exit until the next holder replaces it.

When the wrapper is launched by Bun on Windows, Bun exposes process exit codes through an
8-bit exit-code API. The wrapper preserves every nonzero result as a nonzero status, but the
full 32-bit Win32 value is available only when launched with Node.

The lease supplies one build lane for all worktrees using that lease directory. Keep the existing separate target
directories and kache guidance below. Do not change global Cargo or Git settings,
share a target directory across worktrees, or purge another worktree or cache.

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

## The goat2 folder

`goat2/` holds whole crates from https://github.com/goat-si/goat (MIT), unchanged and in the folder layout
they have there, so a patch applies in both places. It is a Cargo workspace of its own. OpenCodex's names,
texts and settings live in the `ocx-*` crates that use it, and nothing a user sees names it.

Do not edit a file there by hand. `family.lock` records the upstream commit and the Git object ID of every
folder and file, and `bun run family:check` compares them, without the network, on each pull request. When
the lock itself changes, CI also compares it, and the files made from upstream ones, with upstream
(`--upstream <clone>`). In `Cargo.lock` that covers each package and its checksum while no patch is pending. The commands that change the
folder need a clone of the upstream repository outside this checkout:

    git clone --bare --single-branch --branch goat2 https://github.com/goat-si/goat "$CACHE"

The scripts read that clone as it is. Bring an older one up to date before an import:

    git --git-dir "$CACHE" fetch origin goat2:goat2

| Task | Command |
| --- | --- |
| Compare the committed files, or the staged ones | `bun run family:check`, `bun run family:check --staged` |
| Add a crate at the recorded commit | `bun run family:add --cache "$CACHE" <crate>` |
| Move to a newer commit | `bun run family:import --cache "$CACHE"`, with `--to <commit>` for one that is not the newest |
| Record an edit that upstream should get | `bun run family:export --title "<what it does>"` |

- Commit what a command staged, then run `bun run family:check` and `bun run privacy:scan`.
- `family:add` refuses a crate that reads a file outside its own folder until `--with <path>` names that file.
  A crate the npm package needs also goes into the `files` list of `package.json`.
- An edit starts as an uncommitted change of imported files and nothing else. `family:export` writes it to
  `patches/`. Send the patch upstream with `git apply`. The next `family:import` removes it once upstream has
  the change. A release is refused while a patch is older than the previous stable release. `family:check` says
  so earlier wherever that release is known: in a clone with release tags, with `--last-stable <version>`, and
  in a manual run of `rust-crates.yml`. A pull request has no tags and does not check the age.
- `family:import` stops when a patch conflicts and changes nothing.
- Test data there contains made-up keys. `privacy-allow.json` holds their hashes, each for one file. A new
  value fails `bun run privacy:scan`. Look at it first. To accept it, undo what `family:add` or
  `family:import` staged with `git restore --staged --worktree native/goat2`, and run that command again with
  `--accept-privacy-values`. When the files are committed already, run
  `bun run family:import --cache "$CACHE" --to <commit in family.lock> --accept-privacy-values`.
- `family:add --with` takes a file without the executable bit. For one with it, name its folder.
- Until a crate can be imported whole, an `ocx-*` crate may hold a part of it. Such a file names its source on
  line 1, stays private to its crate and is listed in `scripts/family/partial-copies.json`. The check finds a
  copy without that line when the file names goat2 or when the crate it comes from is in `goat2/`. It cannot
  recognize other copied code, so mark a copy when you make it.

ocx-acp, ocx-child and ocx-core-wasm need Rust 1.95, as the imported crates do.

## Porting Rust code

Use [the port template](../.github/PULL_REQUEST_TEMPLATE/port.md) for a port. Fill in the
prompts outside their HTML comments so the answers appear in the pull request.

The Rust checks require 1.95 or newer. Pin the CI version only in
[`rust-crates.yml`](../.github/workflows/rust-crates.yml) under `env.RUST_VERSION`.
The selector checks that version and rejects a tracked `native/rust-toolchain.toml`.
Rustup searches from the working directory, so a file under `native/` would miss
Cargo commands run from the repository root with `--manifest-path`.
`scripts/ci/check-rust-crates.sh` checks the active compiler before invoking Cargo.
For this script, `RUSTC` takes precedence over `CARGO_BUILD_RUSTC`, then `rustc`
on PATH. The script exports that choice to Cargo, overriding local `build.rustc`.
This check leaves the minimum supported Rust version of each library unchanged.
The separate `ci.yml` job uses stable Rust for the helper and ocx-child.

Clippy finds [clippy.toml](clippy.toml) above each package. Add this to each new
OpenCodex package, including packages with build scripts and integration tests.

    [lints.clippy]
    disallowed_methods = "deny"

The selector rejects missing wiring and closer Clippy configurations. The family scripts
generate and verify a separate `goat2/clippy.toml` to stop Clippy inheriting this list
under `-D warnings`. The imported crates keep upstream style. Their license,
TLS and import integrity checks still apply.

- Give each task a shutdown owner. Existing spawns name the join handle, guard,
  or test runtime responsible for them. Keep the future body under lint coverage.
- Return `ExitCode` from main. The child commitment watcher must still terminate
  the entire uncommitted generation when the parent disappears.
- Keep environment reads in configuration modules and command construction in
  process code. In ocx-child, platform.rs owns the detached launcher and Windows
  cleanup. The build scripts and process fixtures have separate, local boundaries.
- Use a narrow `#[expect(clippy::disallowed_methods, reason = "...")]` at the
  boundary. An obsolete expectation fails Clippy. The private upstream ACP
  copies keep the exceptions on their module declarations to preserve their text.
  The selector checks the contents of those files against the reviewed digests in
  `scripts/ci/rust-port-policy.ts`. Review all calls before accepting any update
  to those copies, including their tests.
- PH-14 permits just the existing Unix `setsid()` callback in
  `ocx-child/src/platform.rs` in `spawn_detached_serve`. The child must detach
  before exec and only async-signal-safe operations are valid there. The exception
  expires at 00:00 UTC on 2027-06-30. Replace the callback with a safe session
  launcher and verify detached startup and parent-loss cleanup before removing it.

After building ocx-host, run the lint controls offline. They use its locked Tokio
version and run Cargo from the repository root with `--manifest-path`. Clippy searches
from each package directory. The same calls must fail under ocx-host and pass under
goat2. The probes use each workspace’s own target folder and are removed on exit.

    RUSTUP_TOOLCHAIN=1.95 CARGO_INCREMENTAL=0 bun scripts/ci/check-port-lints.ts

## What CI runs

`.github/workflows/rust-crates.yml` formats, lints and tests the crates a pull
request reaches, on Linux with Rust 1.95. To run the same checks here:

    RUSTUP_TOOLCHAIN=1.95 RUST_CRATES="native/ocx-acp native/ocx-host" bash scripts/ci/check-rust-crates.sh

It also compares ocx-host with the TypeScript proxy when the host, a crate it depends on or
`native/ocx-e2e` changes. Commit first, because the harness refuses a host built from uncommitted
sources or another commit:

    bun install --frozen-lockfile
    RUSTUP_TOOLCHAIN=1.95 cargo build --locked --manifest-path native/ocx-host/Cargo.toml --bin ocx-host
    bun scripts/ci/native-parity.ts --rust-bin native/target/debug/ocx-host

The engines run in a Linux network namespace that has no way to the public network. Without one, for example
on macOS, the harness refuses to start. Add `--allow-open-egress` to run it without the block.

`native/ocx-e2e/known-differences.json` lists what ocx-host still does differently. The comparison fails on a
difference that is not in the list and on a listed one that no longer occurs. So a change that fixes ocx-host also
removes its lines. With the fix committed and the host built from that commit, this rewrites the list:

    bun native/ocx-e2e/verifier/run-m1.ts --engine-a ts --engine-b rust --rust-bin native/target/debug/ocx-host --update-known-differences

A new difference goes to a group named "new", which the check always refuses. So does another value at a listed place.
Fix ocx-host instead of listing a difference that your change caused. Otherwise move each line to a group with a
reason, an owner and an expiry that fit.

A pull request that changes an engine may only remove lines, and a group with its last line. Every other edit of the
list needs its own pull request without an engine change.

### Responses parity cases

The built-in simulator, client and event observer run in the same Bun process. Each case gets
a fresh engine home. The engine runs as a separate process under the existing supervisor.
Use the repository's pinned Bun version for the network namespace probes.

    bun native/ocx-e2e/verifier/run-m1.ts --engine-a ts --engine-b ts --cases R01,R07A,R07B,R07C

Under `native/ocx-e2e/cases/responses/`, each directory named for a dotted case ID holds
`case.json`, `checks.json` and the response bodies. The single `supersedes` alias is the R ID
used in CLI selection, reports, normalization rules and the known-difference list. File references
start at `native/ocx-e2e/`. Shared synthetic configs in `homes/` use a placeholder origin
that the runner replaces with the assigned loopback address. The strict checks file describes
additional expectations for each turn, such as tool arguments, log fields and usage settlement.
The M1 runner accepts serial Responses requests, delta waits, releases, aborts, close waits
and dashboard reads. It rejects unsupported steps.

The simulator serves both provider paths on one HTTP/1 listener. An unlisted dispatch fails.
The only background exemption is a complete, empty GET for a configured provider's model
list, including the dashboard fixture's extra provider. The upstream keeps one recording from engine
startup through shutdown, including any attempt repeated across midnight. An unfinished request head fails the run. A scripted
upload that breaks off after the head contributes to the received count and retains its
target, headers and partial bytes in `abortedUploads`. It consumes no scripted reply and
does not count as a dispatch. A client cancelling a response after a complete request
still appears on that dispatch. The simulator also reports unfinished and aborted uploads
in `otherRequests` for PH-05 readers. The verifier checks that the two views agree.

A request body can be at most 1 MiB. Each epoch admits up to 256 requests and reserves
4 MiB total for request heads, bodies and chunk framing, including 404s. The parser charges
bytes as they arrive, even for partial heads, and reserves the outstanding bytes of each
declared body or chunk before buffering them. Exceeding a limit fails the epoch. Reset
closes outstanding data sockets and starts with a fresh budget. After failure the standalone
diagnostic server accepts one reset request at a time with a separate 8 KiB limit.

The harness hash covers the validated normalization rules loaded by the comparator and
the same registry bytes used for judgement. A local edit to `rules.json` takes effect at
the next process start.

`headerDelayMs` delays the reply head. A file range begins just after the event named by
`from` and includes the event named by `until`. `event:first-text-delta` marks the end of the
first response.output_text.delta frame. `splitAt` offsets count bytes from the range start.
Separate writes can arrive together. To prove streaming, put a gate after the delta,
wait for its text at the client, then release it. A deadline fails the turn and leaves
the gate closed. A reply can finish normally, hold for cancellation, send a FIN before
the terminating chunk (`fin`), or reset the TCP connection (`reset`).

### Approved differences

Pass `--ledger native/ocx-e2e/ledger` or a single entry file to a TS/Rust comparison.
Store each approval in `<id>.json` and use dotted case IDs inside it. Select all cases
named by the supplied entries. An unknown, expired, duplicate or unused approval fails.
The verifier reads UTC time and the current port phase from `verifier/ledger.ts` and
records the clock and digest in the results. Advance the phase there when the port moves on.

Only wording in error or message fields, HTTP reason phrases, SSE spacing and comments,
and Server, Via or X-Powered-By values can qualify. The comparator checks actual values
even when a pattern is broad. Exact matches already in the known-difference list still
count toward that list. The registry update command refuses a ledger.

`ci.yml` checks ocx-child and the remote-workspace helper. Shared port policy changes
and manual check runs select those packages in the Rust workflow too. See
[Cross-platform CI](../structure/ops/cross-platform-ci.md).

The suites under `tests/e2e-style/` skip their namespace cases where a namespace is not available, as on the
self-hosted runners. To run them as the hosted `netns parity` job does, with every skipped case a failure:

    bun scripts/ci/netns-parity-e2e.ts

The harness also checks that its comparator notices defects. This runs the TypeScript engine with one injected
fault at a time, and requires the mismatches that belong to it and no others:

    bun native/ocx-e2e/mutate/run-live.ts --faults all

`--faults pull-request` is the part that the test suite runs. The tests skip it without a network namespace, unless
`OCX_REQUIRE_NETNS=1` makes that a failure. The command itself also runs there with `--allow-open-egress`.

The published-home parity cases live under `native/ocx-e2e/cases/homes/`. Their driver
(`native/ocx-e2e/drive/swap.ts`) admits only checked-in synthetic fixtures, copies them into
the existing isolated-home guard, snapshots exact bytes and SHA-256 values, runs the current
engine before an updater refusal check for a newer state format, and requires every transition to leave no child
process or unexpected observed state change in its isolated temporary-root snapshot. Its configured HOME,
OPENCODEX_HOME, CODEX_HOME and TMPDIR all point inside that root. The PH-12 swap uses this checkout's
TypeScript engine over the published home fixture, not a bundled v2.100.38 package binary. It never imports
`src/` or a Rust engine crate.
