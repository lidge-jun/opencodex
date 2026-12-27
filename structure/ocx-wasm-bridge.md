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

## TypeScript Bridge (`src/lib/ocx-wasm-bridge.ts`)

- `loadOcxCoreBridge()` loads an optional prebuilt `.wasm` artifact (WASI `_start` inside a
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
