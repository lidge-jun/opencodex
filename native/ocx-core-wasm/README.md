# Pure Core WASM Brain (`ocx-core-wasm`)

Zero-I/O, deterministic Rust core (`#![forbid(unsafe_code)]`, `edition = "2024"`,
`rust-version = "1.95"`) combining:

- `ocx-protocol` re-use (`SseDecoder`, `TurnCoordinatorState`, `OutputCommitGate`,
  `TurnReplaySeal`, `is_body_replay_veto`)
- Pure JSON quota parser and failure classifier (`src/quota.rs`). The unchanged upstream crate
  `native/goat2/crates/goat2-usage` reads the buckets and their reset times
- Pure sans-IO Circuit Breaker (`Closed -> Open -> Half-Open`, `src/circuit_breaker.rs`)
- Pure multi-account pool selector with circuit-breaker preflight (`src/pool.rs`)
- Credential generation digest, equal to `credentialGeneration` in TypeScript (`src/credential.rs`)
- Versioned JSON-in / JSON-out ABI (`src/abi.rs`) and WASI stdin/stdout runner
  (`src/bin/ocx_core_wasm_wasi.rs`)

The library target (`[lib]`) uses zero OS I/O, zero network access, zero environment
reads, and zero wall-clock calls. All timestamps (`nowMs`, `checkedAtMs`, `resetAtMs`,
`cooldownUntilMs`, `openUntilMs`) are caller-supplied Unix epoch milliseconds capped at
JavaScript `Number.MAX_SAFE_INTEGER` (`9_007_199_254_740_991`) for exact TS parity.

## Build and Test Commands

Run preflight from the repository root first (see `native/BUILDING.md`):

```bash
bun scripts/rust-preflight.mjs
```

Native formatting, lint, and tests (worktree-local target, non-incremental):

```bash
CARGO_INCREMENTAL=0 cargo fmt --manifest-path native/ocx-core-wasm/Cargo.toml --check
CARGO_INCREMENTAL=0 cargo clippy --offline --locked --manifest-path native/ocx-core-wasm/Cargo.toml --all-targets -- -D warnings
CARGO_INCREMENTAL=0 cargo test --offline --locked --manifest-path native/ocx-core-wasm/Cargo.toml
```

Pure no-OS-I/O `wasm32-unknown-unknown` library verification (requires
`rustup target add wasm32-unknown-unknown`):

```bash
CARGO_INCREMENTAL=0 cargo check --offline --locked --manifest-path native/ocx-core-wasm/Cargo.toml --target wasm32-unknown-unknown --lib
```

Prebuilt WASI `.wasm` artifact for `src/lib/ocx-wasm-bridge.ts` (requires
`rustup target add wasm32-wasip1`):

```bash
CARGO_INCREMENTAL=0 cargo build --offline --locked --manifest-path native/ocx-core-wasm/Cargo.toml --target wasm32-wasip1 --release --bin ocx-core-wasm-wasi
```

The bridge loads only a module that `native/native-set.json` describes. To build the module, copy it to
`native/ocx_core.wasm` and write the manifest for this checkout in one step:

```bash
CARGO_INCREMENTAL=0 bun run build:core-wasm
```

Run it again after the package version or the module changes. A module rebuilt with Cargo alone is a different file
from the one in the manifest, so the bridge refuses it with a `[native-set]` warning until then.

Why WASI `_start` for `.wasm` under `#![forbid(unsafe_code)]`: in Rust 2024 edition,
`#[unsafe(no_mangle)]` and `#[unsafe(export_name)]` are rejected by
`#![forbid(unsafe_code)]`. Compiling `ocx-core-wasm-wasi` to `wasm32-wasip1` exposes a
single safe `_start` entrypoint that reads one bounded JSON request from virtual stdin
and writes one JSON response to virtual stdout inside `src/lib/ocx-wasm-bridge.ts`'s
in-memory `wasi_snapshot_preview1` sandbox (zero host filesystem, env, or clock access).
