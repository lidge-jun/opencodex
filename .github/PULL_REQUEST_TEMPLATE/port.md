## Summary

<!-- P — Scope
Write your answers outside the comments. Publish both checklists as instructed below.
- Work ID (P14-xx)
- Describe the behavior being ported. Give the TypeScript paths, symbols and base commit SHA.
- List what stays out of scope and the work ID responsible for each boundary.
- Name the Rust crates and files that implement the port.
- Give the original goat2 path and commit SHA, or write none.
-->

<!-- A — Contract review
- For the capability matrix, record yes or no for each feature.
- List paired operations for storage, notifications, memory, cancellation and UI.
  Give both sides of each pair, such as subscribing and unsubscribing, or explain why it does not apply.
-->

<!-- B — Implementation
For each applicable JS-to-Rust semantics ID, describe how you preserved the behavior
and name the test. Give an N/A reason for the rest. Group IDs that share a reason.

- [ ] S01 Match JS number formatting and precision, including `42.0` printing as `42` and precision loss above 2^53. Choose `u64` for integral counts or IDs, `f64` for rates or milliseconds, and preserve raw literals for pass-through.
- [ ] S02 Use JS rounding for ties. `Math.round(-2.5)` gives -2 and Rust's `f64::round` gives -3.
- [ ] S03 Preserve falsy defaults (`||` replaces empty strings, zero, false and NaN) and nullish defaults (`??`). Use a truthiness check or `js_or` for `||` instead of `unwrap_or`.
- [ ] S04 Distinguish missing or `undefined` fields from explicit `null`. Use presence-aware deserialization for `Option<Option<T>>` where needed. A serde default alone loses the distinction.
- [ ] S05 Match JSON serialization of `undefined` (omit object fields, emit null in arrays) and NaN (null). Write array-index keys first, then insertion order. Avoid a `serde_json::Value` round trip.
- [ ] S06 Define JSON parsing at the boundary for lone surrogates like `\ud800` and duplicate keys (last wins).
- [ ] S07 Count, slice and sort strings by UTF-16 code units. Reuse the terminal formatting helpers in `ocx-protocol` where applicable.
- [ ] S08 Match JS whitespace handling for BOM and NBSP in `trim` and `\s`. Choose ASCII or Unicode case conversion according to the caller.
- [ ] S09 Check regex lookaround, backreferences and ASCII `\d`. Use `(?-u:\d)` or a parser where Rust regex behavior differs.
- [ ] S10 Preserve Map and Set insertion order, lexicographic default sorting and locale-sensitive `localeCompare`. Keep HashMap iteration order private.
- [ ] S11 Pass the time zone explicitly and match the TypeScript Date fallback on failure.
- [ ] S12 Use monotonic time for durations and wall time for persisted timestamps. Preserve any reliance on wall-clock changes.
- [ ] S13 Match the immediate timeout on overflow beyond 2^31−1 ms. Slow clients must not consume the upstream idle budget. Expect zero callbacks after cancellation.
- [ ] S14 Promises start eagerly and `Promise.race` leaves losers running. Futures are lazy and `select!` can drop losers. Track work that must finish.
- [ ] S15 Track spawned tasks and report a panic as one error termination. Avoid raw `tokio::spawn` and silent success.
- [ ] S16 Settle stream completion, errors and cancellation through one path. Verify one usage row and no leaked sockets. Drop cannot await cleanup.
- [ ] S17 Use one exec module. Match `windowsHide` with `CREATE_NO_WINDOW`, Job Objects and `.cmd` handling. Verify no console windows or leaked grandchildren. Do not use `pre_exec` on macOS.
- [ ] S18 Specify whether each environment value is read at startup, per request or on each access. Check implicit library reads such as `HTTPS_PROXY`.
- [ ] S19 Match TextDecoder with a stateful UTF-8 decoder. Strip the leading BOM and join split characters across chunks. Avoid per-chunk `from_utf8_lossy`.
- [ ] S20 Compare status and retry counts for malformed URL, base64, compression and JSON-RPC inputs.
- [ ] S21 Enumerate both sides of storage, notification, memory, cancellation and UI operations before porting.
- [ ] S22 Keep blocking work such as fsync, SQLite and heavy hashing off Tokio worker threads.

List the files and symbols being deleted, or write none.
-->

## Verification

<!-- C — Parity and review
- List existing and new parity case IDs separately. Give the results for each.
- Record exact commands, tested commit SHAs, result files or artifacts and the independent review outcome.
- Identify skipped checks, coverage gaps and their owners.
-->

<!-- D — Delivery
- Describe the rollback steps, affected state files and compatibility after rollback.
- Include a screenshot for a GUI change.
-->

## Checklist

- [ ] Scope stays focused and avoids unrelated cleanup.
- [ ] Docs or release notes were updated when needed.
- [ ] Security-sensitive changes were reviewed for secrets, auth, and unsafe defaults.

<!-- Publish both checklists by deleting this entire line and the closing comment line below.
### Implementer checklist

- [ ] I matched TypeScript behavior one-to-one before refactoring and listed improvements separately.
- [ ] I verified the TypeScript behavior against source lines or a live run.
- [ ] I documented how each applicable semantics ID is handled, explained every N/A and ran the semantics corpus.
- [ ] Every feature in the capability matrix is marked yes or listed in `blockers[]` if marked no.
- [ ] I ported both sides of every storage, notification, memory, cancellation and UI operation.
- [ ] I left existing parity cases, allow-rules, the ledger, required coverage list, frozen areas and gate scripts unchanged.
- [ ] I documented entry and byte limits and the eviction owner for every new map, queue and cache.
- [ ] I kept retries and account failover inside the turn coordinator.
- [ ] I verified that `ocx-host` calls this code and HTTP or WebSocket parity cases reach it. For pure logic, TypeScript calls WASM and I removed the duplicate TypeScript implementation.
- [ ] Family core crates retain their upstream names and structure.
- [ ] Each latency or memory claim identifies what shrank and links to its measurement artifact.

### Reviewer checklist

- [ ] I opened the original TypeScript source and reviewed it directly.
- [ ] I compared early returns, defaults, error messages, logs and usage accounting line by line.
- [ ] I compared the base SHA with current `dev` and verified that Rust reflects intervening TypeScript changes.
- [ ] I verified that no tests or assertions were deleted or weakened.
- [ ] I checked for hardcoded outputs and branches tailored to individual cases.
- [ ] I checked failures before output, after output, while waiting for a tool and during cancellation.
- [ ] I checked new dependencies for differences in input validation and implicit environment reads.
- [ ] I checked Windows console windows, paths and file locks or marked them `NOT RUN`.
- [ ] I confirmed that this PR deletes the scheduled TypeScript code and that `check:arch` passes.
- [ ] I verified that rollback covers the impact on state files.
- [ ] I confirmed that M1 and M2 results come from this PR's exact commit.
-->
