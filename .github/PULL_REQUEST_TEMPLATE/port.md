## Summary

<!-- P — Port scope. Replace these prompts with the answers.
- 작업 ID / Work ID
- What behavior is being ported? Give the TypeScript paths, symbols and base commit SHA.
- What stays out of scope? Give the owning work ID for each remaining boundary.
- Which Rust crates and files implement the port?
- Family origin — give the goat2 path and upstream SHA, or write none.
-->

<!-- A — Contract review
- Does the capability matrix change? Answer yes or no and identify affected rows.
- List the paired operations on each side, or explain why a pair does not apply.
  Include storage reads and writes, notify subscribe and unsubscribe, memory acquisition
  and release, cancel and cleanup, and UI state changes and restoration.
-->

<!-- B — Implementation
Copy the JS-to-Rust semantics checklist into the description. For each applicable ID,
describe how Rust preserves the behavior and name the test. Give an N/A reason for
each remaining ID. Group IDs only when the same explanation covers them.
- [ ] S01
- [ ] S02
- [ ] S03
- [ ] S04
- [ ] S05
- [ ] S06
- [ ] S07
- [ ] S08
- [ ] S09
- [ ] S10
- [ ] S11
- [ ] S12
- [ ] S13
- [ ] S14
- [ ] S15
- [ ] S16
- [ ] S17
- [ ] S18
- [ ] S19
- [ ] S20
- [ ] S21
- [ ] S22
List deletions, including replaced callers, flags and tests, or explain what remains.
-->

## Verification

<!-- C — Parity and review
- Name existing parity cases and new cases separately, with case IDs and results.
- Give the exact evidence commands, tested commits, artifacts and independent review result.
- Identify skipped checks, coverage gaps and their owners.
-->

<!-- D — Delivery
- Give the rollback steps and state-file impact, including compatibility after rollback.
- Include a screenshot for a GUI change.
-->

## Checklist

- [ ] Scope stays focused and avoids unrelated cleanup.
- [ ] Docs or release notes were updated when needed.
- [ ] Security-sensitive changes were reviewed for secrets, auth, and unsafe defaults.
