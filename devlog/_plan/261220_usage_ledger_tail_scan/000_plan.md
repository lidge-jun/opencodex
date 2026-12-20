# 261220 usage ledger tail scan

A Home with an 8.6 GB `usage.jsonl` spends one core for one to two and a half minutes at a time, over and over, re-reading the whole ledger. This unit makes every usage read on a large, growing ledger cost the bytes appended since the last read, including the passive reads a Remote Link Child makes on its Home. It changes nothing a user sees except the CPU it stops burning. Evidence for the caller analysis is in [001_caller_map.md](001_caller_map.md).

## Loop spec

- **Archetype**: satisfy a specification (performance with fail-first regressions).
- **Trigger**: release lane L1 (P0), measured on ocx 2.100.29 / Bun 1.4.4. Cold `GET /api/usage` took 153 s wall and 136.6 s CPU on a clone of the real ledger. `scanUsageLedgerCooperatively` was 99.4% inclusive.
- **Goal**: reads are O(new bytes) for passive filtered usage reads, retained filtered aggregates and the API-key rollup. The #6959 passive-read guarantees stay intact: no projection, WAL or config writes, and the Home is never made to act.
- **Non-goals**: GUI changes, the Rust port, the passive-read contract itself, source-facets retention (the link relay cannot reach that route, and active reads already use the index), a release or `lane=all` dispatch.
- **Verifier**: fail-first regressions (020, 030), `bun run typecheck`, the focused files, `bun run test:changed`, `bun run structure:check`, `bun run privacy:scan`, exact-head PR CI, and a before/after measurement on a synthetic multi-GB ledger (`.tmp/bench`, not committed).
- **Stop condition**: the fix PR is squash-merged into `dev` with green exact-head CI, and every assigned overlap item has a recorded verdict.
- **Memory artifact**: this unit, plus the codexclaw goalplan `opencodex-release-lane-l1-p0-make-usage-reads-on`.
- **Terminal outcomes**: DONE (landed with SHAs), BLOCKED (`dev` red or a merge condition that cannot be met), NEEDS_HUMAN (a contract decision).
- **Escalation**: a change to the passive-read contract or to a wire schema.
- **Resource bounds**: none stated, host limits apply. `macmini-cf` has 38 GB free, below the 40 GB disk rule, so the multi-GB measurement runs locally (197 GB free).

## Work phases

| Phase | Doc | Depends on | Outcome |
| --- | --- | --- | --- |
| wp0 | this unit | none | Roadmap reviewed |
| wp1 | [010_overlap_prs.md](010_overlap_prs.md) | wp0 | Every assigned PR has a P0/P1/P2 verdict; important ones landed |
| wp2 | [020_passive_tail_retention.md](020_passive_tail_retention.md) | wp0 | Passive and streaming filtered reads append; a lagging index is used |
| wp3 | [030_key_rollup_hotpath.md](030_key_rollup_hotpath.md) | wp2 | The API-key rollup appends; hot-path savings only if measured |

wp2 and wp3 ship in one PR on `fix/usage-ledger-passive-tail-scan` as ordered commits: red regressions first, then the fixes.
