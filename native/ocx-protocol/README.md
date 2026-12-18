# Protocol parity seed

Not linked to the application. From the repository root:

    bun scripts/rust-preflight.mjs
    cargo test --offline --locked --manifest-path native/ocx-protocol/Cargo.toml --lib optional_space_and_field_identity
    bun native/ocx-protocol/compare.ts

The library has no external dependencies. Only the comparison driver uses Bun to
call the existing TypeScript oracle. It generates synthetic, already decoded lines,
checks determinism, then compares one Rust subprocess against the reference and
verifies that a deliberately dropped field fails. The probe is not a wire protocol.
No network traffic, credentials or installed proxy are needed.

Coverage ends at sseFieldValue. Before moving up to provider adapters, compare
stream framing at every byte split, CRLF boundaries, UTF-8, EOF, cancellation,
limits and tool-call ordering. Never substitute UTF-8 byte offsets for JS UTF-16
indices. No release or runtime selection changes are implied.
