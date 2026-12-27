# Shared answer vectors for the pure core

Status: implemented, waiting to merge. Work item U-16a.

## Goal

The pure functions that moved to `native/ocx-core-wasm` exist twice: once in Rust and once in TypeScript.
Both test suites now read the same JSON files under `native/ocx-e2e/vectors/`. Changing one expected
value in a file fails `bun test` and `cargo test`. TypeScript is authoritative, so a Rust answer that
differs from it is a Rust defect.

## Vector files

One vector per file, named `<id>.json`, in `pool/` or `credential/`.

```json
{
  "v": 1,
  "id": "pool.select.sticky_keeps_current",
  "kernel": "pool.select_account",
  "origin": { "kind": "contract", "refs": ["src/providers/account-pool/selector.ts#selectPoolAccount"], "license": "MIT" },
  "now": "2026-12-27T00:00:00Z",
  "random": [],
  "input": {},
  "expect": { "ok": true, "data": {} }
}
```

- `now` is the only clock. The runners add it to the request as `nowMs`, and an input that brings its own
  `nowMs` is refused.
- `random` lists the random draws in order. None of these functions draws, so it is empty and both runners
  refuse anything else.
- An expected error is `{ "ok": false, "error": { "code": "..." } }`. Messages are not part of the contract.

| Kernel | Rust | TypeScript |
|---|---|---|
| `pool.select_account` | `src/pool.rs` | bridge mirror and the live `selectPoolAccount` |
| `pool.fail_over_after_429` | `src/pool.rs` | bridge mirror and the live `selectPoolAccount` |
| `quota.parse_usage_output` | `src/quota.rs` | bridge mirror and the live `parseAgyUsageGroups` |
| `quota.classify_usage_failure` | `src/quota.rs` | bridge mirror and the live `classifyAgyUsage` |
| `circuit.peek`, `circuit.admit`, `circuit.record` | `src/circuit_breaker.rs` | bridge mirror |
| `protocol.evaluate_turn` (D12 rows only) | `src/protocol.rs` | bridge mirror |
| `credential.generation` | `src/credential.rs` (new) | the live `credentialGeneration` |

## Differences between pool.rs and the live selector

All of these are fixed in `pool.rs` and in its mirror in `src/lib/ocx-wasm-bridge.ts`. No production code
calls the pool functions of the core yet, so no request changes.

| Topic | Core before | Live selector, and the core now |
|---|---|---|
| Account order | id bytes | stored list order |
| Accounts per request | 3 | 6 |
| Sticky account unusable | account with the most quota left | next account in stored order, wrapping |
| Pinned or only account | blocked by cooldown, quota and sign-in readings | used, the provider answers for it |
| Conversation account | no input for it | kept under round-robin and least-used |
| Sign-in verdict | trusted forever | trusted for five minutes |
| Window past its reset | counts as full | counts as unknown |
| Old reading without a reset time | counts | ignored when the reading is stale |
| Several quota groups of one family | every bucket counts | a later group adds only windows the earlier ones lack |

An open circuit still blocks a pinned or only account. The live selector has no circuit input to compare.
Until such an account was tried, its retry time is the circuit's alone, because its other readings do not block it.

## Differences that stay

The quota functions of the core and the live parser in `src/adapters/agy-acp/usage.ts` have different rules.
The core shares its rules with `native/ocx-acp`, and later work replaces both with one shared
crate, so the parser in `quota.rs` keeps its answers here. The Bun test lists the known differences, one
vector each, and fails when one disappears. The list holds examples and may not be complete.

| Input | Core | Live parser |
|---|---|---|
| Reply of `agy usage --json` without `num_turns` | accepted | refused |
| A window other than `5h` and `weekly` | kept as `other` | dropped |
| Two buckets with one window and different ids in a group | both kept | the first kept |
| A group that holds buckets of two model families | the whole group gets one family | each bucket gets its own |
| A Gemini bucket in a group named after Claude | Claude and GPT | Gemini |
| A reset time with an offset such as `+09:00` | unknown | read |
| "Authentication required" and similar texts | `needs_login` | `error` |
| Both a sign-in and an eligibility message | `not_eligible` | `needs_login` |

## D12 rows

| Situation | Vector |
|---|---|
| 429 before any output | another account is selected and the turn may be sent again |
| 429 after text, reasoning or a tool call | the turn may not be sent again |
| Waiting for a tool result | the account is pinned and stays, also when another request marked it 429 |
| 429 after the tool result and before new output | another account is selected |
| Sixth account refused | no further switch |

The core has no tool state. The caller knows that a tool result is pending and asks with the `pinned`
strategy, and the vectors check only that a pinned request never moves. No production caller asks the core
yet, so the change that connects one has to test the step into the pin and out of it.

Two more rows have no core function: bounded retries of a transient error on the same account, and accounts
that are never switched automatically. The caller decides both before it asks the core.

## Credential limits

A token with half of a surrogate pair is refused in Rust, while TypeScript hashes it. Rust text cannot hold
one, and no HTTP request could send it. A refused credential gives an error without its content.

## CI

A change to a vector file alone has to run both suites. `scripts/ci/rust-crates.ts` selects
`ocx-core-wasm` for `native/ocx-e2e/vectors/`, and the `ci` path filter in `ci.yml` includes the same folder.

## Verification

- `cargo test`, `cargo clippy` and `cargo fmt --check` in `native/ocx-core-wasm` with Rust 1.95
- `bun test tests/lib/ocx-core-shared-vectors.test.ts` and the suites of the changed areas
- One expected value of every vector file changed on disk, one file at a time, with both suites run each
  time. Both suites also change every expected leaf in memory and require a mismatch.
- Every pool vector through the compiled WASI module
- `typecheck`, `check:arch`, `check:test-roster`, `structure:check`, `privacy:scan`
