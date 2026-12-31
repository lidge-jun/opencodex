# Provenance

The rows of docs/PROVENANCE.md in https://github.com/goat-si/goat at commit
76d9aa1b39b19ce2681784d9b0fc3ef974448d8e that describe the files in this folder.
Written by scripts/family. Do not edit it.

## Update dialog lists only what needs updating (2026-12-05)

| GOAT 2 path | v1 source | Treatment |
|---|---|---|
| packages/secret-redaction/rules.json `cli-secret-flag`; crates/goat2-host/src/secrets/mod.rs `redact_tool_outputs` / `redact_item` / `redact_in_place`, called in core/mod.rs append_with / append_if / append_decided (before sealing) and core/commands.rs (command output read back from the engine) | apps/server/src/observability/LogTextRedaction.ts:16 (`CREDENTIAL_KEY`), :275 (`ASSIGNMENT`, name=value / name: value in log text only) | incident 2026-12-01 (a ps listing in a subagent's tool output showed an exec daemon's --auth-token / --pty-auth-token / --trace-auth-token argv): new rule for the value after a command-line flag whose last name part is a credential name (v1's name list), with = or spaces, bare or quoted; v1 never redacted tool output, and had no space-separated flag form. Every command item the host stores, publishes or reads back (input and output, every engine) passes the shared ruleset before goat.jsonl, blobs, clients or later GOAT model contexts see it. Not reachable from GOAT: the engine's own model saw its tool output first. |

| GOAT 2 path | Source path (goat origin/dev) | How |
|---|---|---|
| LICENSE | — | MIT License (`Copyright (c) 2026 goat-si contributors`); T3 Code MIT text preserved in `LICENSES/T3-Code-MIT.txt`, `apps/web/src/LICENSE`, and `packages/v1/LICENSE` |
| NOTICE | NOTICE | Updated third-party notices: T3 Code scoped to the lifted web files (`apps/web/v1-lift-manifest.json`), `packages/v1/`, and tracked lifted files |

## packages/secret-redaction and goat2-host secrets::redact (lane P3-V, owner decision 2026-11-29)

| GOAT 2 path | Source (goat 916b5ccc1b2) | How |
|---|---|---|
| packages/secret-redaction/rules.json | apps/server/src/preview/PreviewPrivateMode.ts:20-29 (password and secret autocomplete fields); apps/server/src/preview/inPageFetch.ts:235-256 (`SECRET_NAME`, `authorization` / `cookie` / `set-cookie` header lines, JSON pairs with a secret-named key, case-sensitive token-shaped `Bearer` / `Basic`) | lifted as data, the one ruleset (owner: no second ruleset). Added: card autocomplete tokens (`cc-number`, `cc-csc`, `cc-exp*`), field name or id matching the secret-name pattern, query parameters with a secret name, JWT, `sk-`, GitHub (`gh?_`, `github_pat_`), Slack (`xox?-`), AWS access keys, and Luhn-checked 12-19 digit card numbers; `otp`, `cvc`, `cvv` added to the secret-name pattern. Patterns avoid lookaround, backreferences, `\s`, `\w`, `\b` and `.` so JavaScript and Rust match the same characters (v1's `\b` and `\w` became explicit ASCII classes with a kept leading group). Not carried: v1 `redactCookieValues` (masks the tab's actual cookie values; it needs runtime values, so it stays with the capturing code in P3-B). |
| crates/goat2-secret-redaction/src/lib.rs (was crates/goat2-host/src/secrets/redact.rs; goat2-host re-exports it as `secrets::redact`) | new | thin Rust engine over the same rules.json (`include_str!`), same three functions plus `redact_diagnostic`, for host logs and engine-driver diagnostics; its own crate so goat2-engine-codex can use it (lane B). |
| packages/secret-redaction/fixtures.json | new | the drift guard: both engines must produce exactly these outputs (vitest and `secrets::redact::tests`), each also checked idempotent; a Rust test checks the `include_str!` path stays the workspace file. |

## goat2-usage (F-03, 2026-12-27)

| `crates/goat2-usage/src/` | From, at `0635d14af2` | Treatment |
|---|---|---|
| `usage.rs` | `crates/goat2-contracts/src/usage.rs` | Types, deserializers and `sanitize_usage_status_detail` verbatim. The ts-rs and schemars attributes are wrapped in `cfg_attr(goat2_contract_schema, ..)`, and `ProviderUsageSnapshot` and `ProviderWireUsage` take the provider instance id as a type parameter. `usage_account_identity` (SHA-256) and the machine reports (`MachineRef`) stay in goat2-contracts. |
| `time.rs` | `crates/goat2-engine-api/src/time.rs` | Formatting and parsing verbatim. `now_ms`, `now_rfc3339` and `rfc3339_after` read the clock and stay. |
| `claude/{usage,models,launch}.rs` | crates/goat2-engine-claude/src/usage.rs, models.rs (two model id helpers), launch/parse.rs (`valid_auto_compact_window`) | Verbatim, generic over the provider instance id, except that the model catalog text and the settings file reader are parameters. The engine passes its bundled catalog and reads the files. |
| `codex/usage.rs` | `crates/goat2-engine-codex/src/usage.rs, usage_credits_tests.rs` | Verbatim, generic over the provider instance id. |
| `usage_grok.rs` | `crates/goat2-engine-acp/src/usage_grok.rs` | `grok_usage_response_to_snapshot` verbatim. The credential gates and the billing request stay. |
| `usage_antigravity.rs` | `crates/goat2-engine-acp/src/usage_antigravity.rs` | The parsing of the `/usage` answer verbatim. Running `agy` stays. |
| `muse/usage.rs` | `crates/goat2-engine-sdk/src/muse/usage.rs` | Verbatim. |
| `serde_util.rs, limits.rs, open_enum.rs` | the same files in crates/goat2-contracts/src | Only the parts the usage types need. goat2-contracts re-exports the field rules and the limit. The `open_enum!` copy has no schema traits. |
