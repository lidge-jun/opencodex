## Summary

<!-- P — Scope
Replace the prompts with answers outside the comments.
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

- [ ] S01 Numeric types, ranges and precision
- [ ] S02 Rounding, including negative ties
- [ ] S03 Fallbacks with `||` and `??`
- [ ] S04 Missing values, `undefined` and `null`
- [ ] S05 JSON serialization
- [ ] S06 JSON parsing
- [ ] S07 String length in UTF-16 code units
- [ ] S08 Whitespace and case conversion, including BOM and Unicode
- [ ] S09 Regular expression behavior
- [ ] S10 Ordering with Map, Set and `localeCompare`
- [ ] S11 Dates, times and time zones
- [ ] S12 Wall clocks and monotonic clocks
- [ ] S13 Timer scheduling and cleanup
- [ ] S14 When asynchronous work starts
- [ ] S15 Unhandled errors and rejected promises
- [ ] S16 Stream cancellation
- [ ] S17 Child processes on Windows (`windowsHide`, `CREATE_NO_WINDOW`, Job Objects and `.cmd`) and the macOS ban on `pre_exec`
- [ ] S18 When environment variables are read
- [ ] S19 Bytes, characters and encoding
- [ ] S20 Differences between libraries
- [ ] S21 Paired operations and their cleanup
- [ ] S22 Synchronous work and blocking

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
