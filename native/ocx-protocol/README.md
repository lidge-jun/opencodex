# Protocol parity crate (`ocx-protocol`)

Pure sans-IO protocol library under evaluation (serde wire types,
`#![forbid(unsafe_code)]`, `edition = "2024"`, `rust-version = "1.90"`). The host and WASM core use the library. From the repository root:

    bun scripts/rust-preflight.mjs
    bun scripts/with-build-lease.mjs -- cargo test --offline --locked --manifest-path native/ocx-protocol/Cargo.toml
    bun native/ocx-protocol/compare.ts
    bun native/ocx-protocol/compare-stream.ts

Modules:

- `sse_field_value` (`src/lib.rs`) — field helper matching `src/lib/sse-fields.ts`
- `sse_decoder` (`src/sse_decoder.rs`) — streaming UTF-8/SSE decoder matching `src/lib/sse-decoder.ts`
- `frame_buffer` / `terminal_boundary` (`src/frame_buffer.rs`, `src/terminal_boundary.rs`) — byte-bounded SSE framing and single-terminal / `[DONE]` boundary matching `src/server/sse-frame-buffer.ts` and `src/server/relay.ts`
- `turn_state` / `commit_gate` / `execution_budget` (`src/turn_state.rs`, `src/commit_gate.rs`, `src/execution_budget.rs`) — pure sans-IO `TurnCoordinatorState`, `OutputCommitGate`, `TurnReplaySeal`, and `ExecutionBudget`
- `runtime_capabilities` — authenticated proxy capabilities and baseline negotiation, sharing a fixture with TypeScript.

Only the comparison drivers (`compare.ts`,
`compare-stream.ts`) use Bun to call the existing TypeScript oracles, check determinism,
compare one Rust subprocess against the reference, and verify mutated traces fail.
No network traffic, credentials or installed proxy are needed.
