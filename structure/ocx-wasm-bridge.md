# Pure Core WASM Brain and TypeScript Bridge

`native/ocx-core-wasm/` and `src/lib/ocx-wasm-bridge.ts` provide a deterministic, zero-I/O
Rust core and its TypeScript bridge for protocol helpers, account quota parsing,
multi-account pool selection, and a sans-IO circuit breaker.

## Pure Rust Core (`native/ocx-core-wasm/`)

- Enforces `#![forbid(unsafe_code)]` across `[lib]` and `[[bin]]` with `edition = "2024"`
  and `rust-version = "1.95"`.
- Re-uses `native/ocx-protocol/` (`SseDecoder`, `TurnCoordinatorState`, `OutputCommitGate`,
  `TurnReplaySeal`, `is_body_replay_veto`) and `native/goat2/crates/goat2-usage/`, which depends on
  `serde` and `serde_json` only. The library target performs no filesystem,
  network, environment, randomness, or wall-clock I/O.
- `native/ocx-core-wasm/src/quota.rs` parses official `agy` usage JSON payloads with strict
  UTC ISO-8601 timestamps, finite-float clamping (`-0.0 -> 0.0`), and privacy-safe failure
  classification (`not_eligible`, `needs_login`, `error`). `goat2-usage` reads each bucket and its reset
  time. `quota.rs` keeps the groups, the first of equal ids, the exact fraction and the error codes, and it
  passes on only the UTC times that the TypeScript copy accepts, because `goat2-usage` accepts more.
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
- `native/ocx-core-wasm/src/client_patch/mod.rs` provides pure, zero-I/O, format-preserving surgical
  patchers for JSON/JSONC/JSON5 (`jsonc.rs`, `jsonc_scan.rs`), TOML root keys, section keys, and
  `[table]` blocks (`toml.rs`, `toml_lex.rs`, `toml_validate.rs`), and `.env` files (`dotenv.rs`),
  exposed over the JSON ABI via `client_patch_jsonc`, `client_patch_toml`, and `client_patch_dotenv`.
  Each patcher preserves comments, sibling key order, indentation, quoting, BOM, and line endings,
  guarantees 0-byte round-trip restoration when removing owned entries (with SHA-256 absent-EOF-newline
  provenance), and fails closed without corruption on duplicate keys, comment conflicts, or malformed syntax.
- `native/ocx-core-wasm/src/client_project/mod.rs` provides pure, zero-I/O canonical MCP server
  validation and 8-client projection (`mcp.rs` for Claude Code, Codex, Gemini CLI, Grok Build, OpenCode,
  OpenClaw, Hermes, and Kimi Code, rejecting unknown keys and mixed transport keys), `SKILL.md` YAML
  frontmatter parsing and skill tree path/symlink/Windows-reserved-name/case-collision validation
  (`frontmatter.rs`), and lossless `<!-- opencodex:begin prompt=<id> -->` / `<!-- opencodex:end -->`
  prompt section fencing with 0-byte round-trip removal (`fence.rs`). Exposed over the JSON ABI via
  `client_project_mcp`, `client_parse_mcp`, `client_parse_frontmatter`, `client_validate_skill_paths`,
  and `client_fence_prompt`.
- `native/ocx-core-wasm/src/client_link.rs` implements the pure, zero-I/O `ocx://v1/import?data=<base64url JSON>`
  deep-link parser and security validator (`client_parse_link` ABI op). It enforces `schema = 1`,
  `1..=8` items of kind `mcp | skill | prompt | provider`, a 16 KiB decoded ceiling, strict UTF-8 and
  duplicate-key/unknown-key rejection, forbids `enabled`, environment-variable interpolation
  (`${NAME}`, `$NAME`, `%NAME%`, `{env:...}`), secret/token-helper keys, literal values in `env`/`headers`
  (names only), UNC paths, relative `cwd`, non-http/https URLs, URL userinfo, and unpinned skill sources
  (requiring `github.com`, a 40-hex commit SHA, and a safe relative path), while never echoing raw
  untrusted values in rejection messages.
- `src/hub/client-facts.ts` records the verified vs unverified capability table across the 8 hub clients
  (MCP config formats, container paths, transports, key shapes, skills directories, and global prompt
  files), enforcing that unverified cells default to unsupported (`supported: false`).
- `native/ocx-core-wasm/src/cost.rs` implements pure token-to-cost math (base/cache read/5m & 1h
  cache write, optional reasoning/audio/image modalities, long-context tier thresholds, custom user
  overlays, missing-price handling, credit billing, provider-reported cost summation, and
  `> 2^32` integer-safe token counts with `<= 1e-6` USD parity against `src/usage/{cost,entry-cost,provider-cost}.ts`),
  exposed via `calculate_usage_cost` and `sum_provider_costs` in `abi.rs`.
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
  evaluation (`src/providers/account-pool/circuit-state.ts`), hinted upstream error
  body replay-veto inspection (`src/lib/turn-replay-receipt.ts`), and pure usage cost helpers
  (`src/usage/cost.ts`, `src/usage/entry-cost.ts`, `src/usage/provider-cost.ts`).

## Shared file and wire formats

`native/ocx-e2e/vectors/formats/` holds seven v1 questions. Each file is named for its dotted id.
tests/e2e-style/parity-harness-formats.test.ts loads the inventory through the parity loader and
gives only the kernel, input and clock to `tests/helpers/parity-format-answer.ts`. Each answer runs
in a new Bun process and temporary home. The TypeScript reader and writer are authoritative.
The Rust shared-vector test currently reads only the pool and credential folders.

- Runtime port JSON has two-space indentation and a final LF. The PID file contains decimal digits
  without an LF. The usage ledger appends compact UTF-8 JSON with one LF per row.
- The reasoning and compaction vectors bind the exact base64 spellings of `ocxr1:` and `ocx1:`
  and the expansion of retained `ocx2:` history into the summary and replay messages.
- The proxy table distinguishes configured routing from the broader process exemption check.
  Body limits cover declared, observed and decoded byte counts and the compressed ratio ceiling.
  The zstd fixture binds both the outbound frame and independent decoding at the size limit.

### Test-only HTTP observations

`src/server/responses/pre-send.ts` accepts one observer from a Bun test entrypoint. With no observer,
the call sites only check the slot. No body copy, stream wrapper, timer or Lab activation runs.
`src/adapters/openai-responses/passthrough.ts` reports each build in order through
`up.edit.history`, `up.edit.pairing`, `up.edit.destination`, `up.edit.tools`, `up.edit.compaction`
and `up.edit.finalize`. The last snapshot is the object about to be serialized.
`src/server/responses/http-send.ts` reports `up.request` after admission and HTTP body coding.
`src/server/index/serve-options.ts` hands the final Responses, Chat and Messages POST responses to
`down.events` before Bun sends them.

`tests/helpers/parity-pre-send.ts` owns the synthetic fixture's credential aliases and redaction.
The recorder snapshots each outbound request before executor entry. Only a returned response confirms
the send. A refused or unconfirmed attempt is omitted and marks the run incomplete.
The upstream fixture supplies provider and connection aliases in confirmed send order. Each
target keeps its path and query. Sensitive targets are withheld and mark the run incomplete.
Each finalized passthrough build has a fresh header object. The test observer keys the build by
object identity and follows it through the physical dispatch receipt in
`src/server/responses/passthrough-dispatch.ts`. Only the corresponding HTTP response confirms it.
An independent send of identical bytes cannot hide an earlier refusal.
The server tap keeps its own timestamped chunks in the emissions trace. The test client supplies
the observed status line and raw header pairs in tap order, each read as it arrives, and its own close
reason. The recorder redacts each header line separately so repeated fields remain distinct.
Only those client observations supply PH-05 client events. Each read and parsed SSE event takes its
place in the timeline immediately. SSE uses the parser's effective type, including types in data-only
frames. Payloads stay private until the complete byte streams match and
pass redaction checks. A disconnect or mismatched bytes makes the run incomplete even after the server
has finished. Missing, unsafe or mismatched status lines prevent the recorder from returning a record.
Unsafe, unsupported or over-8-MiB bodies and incomplete snapshots prevent a successful recording.
The ordered edit trace accompanies the schema-checked request and client events. A complete comparison
still needs the harness's upstream closures, process tree and home snapshots.
tests/e2e-style/parity-harness-recorder.test.ts checks the real HTTP exchange and planted secrets.

## Verification

- tests/lib/native-set.test.ts covers modules from another build, wrong targets, missing and truncated files, the
  single read, strict failures and the startup report. tests/ci-workflows/native-set-release.test.ts covers the generator
  and runs the release step against packed tarballs.
- `native/ocx-core-wasm/tests/` covers circuit-breaker lifecycles, pool preflight and quota
  parsing, the inputs that `goat2-usage` alone answers differently (`quota_goat2.rs`),
  protocol JSON ABI, surgical client config patching across all supported formats (`client_patch.rs`),
  8-client MCP projection, skill frontmatter/path validation, prompt fencing, and deep-link security
  validation (`client_project_and_link.rs`), the `ocx-core-wasm-wasi` stdin/stdout binary, and the
  shared golden corpus in `native/ocx-e2e/vectors/wasm/golden_parity_vectors.json`.
- tests/hub/client-facts.test.ts verifies the 8-client capability matrix and the unverified-defaults-to-unsupported invariant.
- `native/ocx-e2e/vectors/` holds the answers both languages must give for account selection, 429
  failover, quota parsing, the circuit breaker and credential generations.
  native/ocx-core-wasm/tests/shared_vectors.rs and tests/lib/ocx-core-shared-vectors.test.ts read
  the same files, and a change to a vector alone runs both suites in CI. The Bun test also compares
  the account vectors with the live selector, and the quota vectors with the live parser in
  `src/adapters/agy-acp/usage.ts`. It lists the quota answers that still differ.
- tests/lib/ocx-wasm-bridge.test.ts and tests/lib/ocx-wasm-core-brain.test.ts cover WASM loading,
  fail-closed `requireWasm`, in-process WASI `WebAssembly.Module` execution (`fd_read`,
  `random_get`, `fd_write`, OOB `EFAULT`, nonzero exit, post-load `wasm_trap`), structured JSON
  parity against the shared golden vectors, live runtime fallback/health/circuit/replay-veto
  wiring, and production entrypoint reachability.
