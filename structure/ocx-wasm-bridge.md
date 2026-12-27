# Pure Core WASM Brain and TypeScript Bridge

`native/ocx-core-wasm/` and `src/lib/ocx-wasm-bridge.ts` provide a deterministic, zero-I/O
Rust core and its TypeScript bridge for protocol helpers, account quota parsing,
multi-account pool selection, and a sans-IO circuit breaker.

## Pure Rust Core (`native/ocx-core-wasm/`)

- Enforces `#![forbid(unsafe_code)]` across `[lib]` and `[[bin]]` with `edition = "2024"`
  and `rust-version = "1.90"`.
- Re-uses `native/ocx-protocol/` (`SseDecoder`, `TurnCoordinatorState`, `OutputCommitGate`,
  `TurnReplaySeal`, `is_body_replay_veto`) with `serde` and `serde_json` only; the library
  target performs no filesystem, network, environment, randomness, or wall-clock I/O.
- `native/ocx-core-wasm/src/quota.rs` parses official `agy` usage JSON payloads with strict
  UTC ISO-8601 timestamps, finite-float clamping (`-0.0 -> 0.0`), and privacy-safe failure
  classification (`not_eligible`, `needs_login`, `error`).
- `native/ocx-core-wasm/src/circuit_breaker.rs` implements a deterministic `Closed -> Open -> Half-Open`
  circuit breaker with `failureThreshold`, `successThreshold`, `openTimeoutMs`,
  `halfOpenMaxProbes` concurrency caps, monotonic `generation` fencing, double-settlement
  guards (`halfOpenInFlight == 0`), NTP backward-clock safety, and `MAX_SAFE_INTEGER` bounds.
  A `CircuitBreakerSnapshot` ignores unknown fields, so state from a newer build still loads,
  while known snapshot fields, `CircuitBreakerConfig` and request envelopes stay strict.
- `halfOpenInFlight` belongs to the working snapshot because the JSON ABI is stateless. Nothing may
  store it: a probe dies with its process, and a stored count would hold a half-open slot forever.
  A caller that writes a snapshot to disk uses `PersistedCircuitBreakerSnapshot` in Rust, or
  `toPersistedCircuitSnapshot` and `restoreCircuitSnapshot` in TypeScript. Restoring starts at zero
  even when the file carries a count. No production caller stores a snapshot yet.
- `native/ocx-core-wasm/src/pool.rs` implements `sticky_cache`, `round_robin`, `least_used`,
  and `pinned` selection with the answers of the live selector in
  `src/providers/account-pool/selector.ts`, which is authoritative. Accounts keep their stored order,
  a turn uses at most six of them, and readings never block a pinned or only account. `circuit_open`
  preflight skips are an addition of the core.
- `native/ocx-core-wasm/src/credential.rs` computes the same digest as `credentialGeneration` in
  `src/oauth/store.ts`. It is a library function and has no ABI operation, so credentials do not
  cross the WASM boundary.
- `native/ocx-core-wasm/src/input.rs` reads ABI requests as the TypeScript mirror does: every number is
  a double, and objects and enum strings are not accepted in any other form.
- `native/ocx-core-wasm/src/abi.rs` exposes versioned JSON-in / JSON-out operations
  (`abiVersion: 1`), and `native/ocx-core-wasm/src/bin/ocx_core_wasm_wasi.rs` exposes a
  bounded 4 MiB stdin/stdout WASI (`wasm32-wasip1`) dispatcher without `unsafe`. Building
  `wasm32-unknown-unknown` or `wasm32-wasip1` artifacts requires installing those rustup
  targets (`native/ocx-core-wasm/README.md`).

## Native set manifest (`src/lib/native-set.ts`)

- `native/native-set.json` lists the native files of one build as `{ id, path, size, sha256, abi, target?, need }`
  and names the package `version` and source `commit`. `scripts/generate-native-set.ts` writes it, and both
  the manifest and the files it lists are untracked build output.
- The running package supplies the expected version, commit and target. A manifest for another version or
  commit is refused with everything in it, so files from two builds never mix, also when their ABI numbers match.
  Only a released package knows its commit (`gitHead` in `package.json`). A source checkout compares the version alone.
- Each file is read once. Size and SHA-256 are computed on that buffer, and the caller receives the buffer.
  `loadOcxCoreBridge()` compiles it and never opens the path again. Bytes, `wasmPath` and
  `OCX_CORE_WASM_PATH` have to match the manifest entry too.
- `src/server/background-lifecycle.ts` checks the set when a server starts and prints one `[native-set]` JSON line per
  refusal, without local paths. A refused `required` artifact leaves its TypeScript copy in use. A refused
  `optional` artifact disables that capability. Neither stops the server, unless the operator set
  `OCX_WASM_BRAIN_REQUIRE=1` and the core module is the refused one.
- `verifyNativeSet(source, "strict")` returns `{ ok: false, failure }` for a refused manifest or required artifact.
  `requireWasm` throws a `NativeIntegrityError`. An update that must roll back uses these once the TypeScript copy is gone.
- `REQUIRED_NATIVE_ARTIFACTS` names what the code cannot do without and the ABI it speaks. A manifest that leaves such an
  artifact out, calls it optional or names another ABI is refused for it, at startup and at load alike. An updater
  checks a new release with that release's own code.
- The running package follows links, because `bun install --backend=symlink` creates them and the digest decides what is
  accepted. The release check refuses links.
- A new artifact needs an entry in `NATIVE_SET_SPECS` and in `files` of `package.json`. The runtime
  takes ids, paths and targets from the manifest.
- Standalone archives, the desktop app and the container image carry no native set. They use the TypeScript copy. A
  compiled binary does not look for a set beside itself, because it could not tell which commit that set belongs to.

### Release steps

- `package-npm` in `.github/workflows/release.yml` runs `.github/actions/build-native-set/`. It builds
  `native/ocx_core.wasm` from the selected source with the Rust version of `.github/workflows/rust-crates.yml` and records
  it with the release version and source SHA. A missing required artifact or a module that does not load fails the job.
- `verify-release` runs `scripts/ci/verify-packed-native-set.sh` from the trusted workflow revision. It checks `native/`
  as unpacked from the tarball, and the manifest has to be the one whose digest `package-npm` reported before the
  package's lifecycle scripts ran. A package without a matching set is not published.
- A source from before the manifest existed cannot pass that step. This includes resuming its release.

## TypeScript Bridge (`src/lib/ocx-wasm-bridge.ts`)

- `loadOcxCoreBridge()` loads this build's verified `.wasm` artifact (WASI `_start` inside a
  bounds-checked memory-only `wasi_snapshot_preview1` sandbox with zero host filesystem, env,
  or clock access and deterministic zero-byte `random_get`, or an optional linear-memory ABI),
  probes both `circuitPeek` and `evaluateTurn`, rejects nonzero exit codes with `ok: true`
  stdout, converts post-load guest traps into `wasm_trap` envelopes, and falls back
  deterministically to TypeScript parity (`backend: "ts-fallback"`) when `.wasm` is absent
  or fails load probes unless `requireWasm: true` is set.
- `src/lib/ocx-wasm-bridge.ts` has no dependency on `src/lab/` and mirrors Rust serde field
  validation, stored-order account selection, strict UTC parsing,
  `ocx-protocol` commit-gate/replay-veto classification, and circuit-breaker transitions.
- `src/lib/ocx-core-brain.ts` wires `src/lib/ocx-wasm-bridge.ts` into live production entrypoints
  with zero-I/O default-off behavior (`OCX_WASM_BRAIN=1` opt-in, instant fallback to
  `ts-fallback` when `.wasm` is absent): server background lifecycle warmup
  (`src/server/background-lifecycle.ts`), scalar-only `coreBrain` health diagnostics on
  `GET /api/system/health` (`src/server/management/system-routes.ts`), account circuit-breaker
  evaluation (`src/providers/account-pool/unified-pool-contract.ts`), and hinted upstream error
  body replay-veto inspection (`src/lib/turn-replay-receipt.ts`).

## Verification

- `tests/lib/native-set.test.ts` covers modules from another build, wrong targets, missing and truncated files, the
  single read, strict failures and the startup report. `tests/ci-workflows/native-set-release.test.ts` covers the generator
  and runs the release step against packed tarballs.
- `native/ocx-core-wasm/tests/` covers circuit-breaker lifecycles, pool preflight and quota
  parsing, protocol JSON ABI, the `ocx-core-wasm-wasi` stdin/stdout binary, and the shared
  golden corpus in `native/ocx-core-wasm/tests/fixtures/golden_parity_vectors.json`.
- `native/ocx-e2e/vectors/` holds the answers both languages must give for account selection, 429
  failover, quota parsing, the circuit breaker and credential generations.
  `native/ocx-core-wasm/tests/shared_vectors.rs` and `tests/lib/ocx-core-shared-vectors.test.ts` read
  the same files, and a change to a vector alone runs both suites in CI. The Bun test also compares
  the account vectors with the live selector, and the quota vectors with the live parser in
  `src/adapters/agy-acp/usage.ts`. It lists the quota answers that still differ.
- `tests/lib/ocx-wasm-bridge.test.ts` and `tests/lib/ocx-wasm-core-brain.test.ts` cover WASM loading,
  fail-closed `requireWasm`, in-process WASI `WebAssembly.Module` execution (`fd_read`,
  `random_get`, `fd_write`, OOB `EFAULT`, nonzero exit, post-load `wasm_trap`), structured JSON
  parity against the shared golden vectors, live runtime fallback/health/circuit/replay-veto
  wiring, and production entrypoint reachability.
