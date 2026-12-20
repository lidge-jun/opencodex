# 002 Audit dispositions

Two read-only Terra audit rounds on this unit, with each blocker and where the plan answers it.

| Round | Blocker | Disposition | Where |
| --- | --- | --- | --- |
| 1 | Streaming appends skip same-size rewrite and shrink checks | Accepted: a shared `retainedStateRequiresRebuild` runs before every append (base, filtered, JEV) | 020 A1 |
| 1 | Provisional torn-row diagnostics become sticky | Accepted: committed counts plus the current provisional row | 020 A2, R2-3 |
| 1 | Per-request API-key timestamp arrays are unbounded | Accepted, then superseded: the rollup reads grouped counts from the projection | 030 round 2 |
| 1 | Prefix and suffix can mix snapshots under a concurrent rewrite | Accepted as a stated mutation model equal to the existing append paths, plus a replace-mid-read regression | 020 A3 |
| 1 | Regressions could pass vacuously on dev | Accepted: assert oracle equality, nonzero scans and scanned bytes; record red results on dev | 020 A4, 030 |
| 2 | Bucket memory is not bounded by the configured key count | Removed by the projection-grouped rollup | 030 round 2 |
| 2 | Clock rollback and future-row handling | Removed by the projection-grouped rollup (exact at read time) | 030 round 2 |
| 2 | Counts must be rebased when the index catches up; `unknown` torn status | Accepted: replace on a candidate append, add on a streaming append; unknown with nonzero counters streams | 020 R2-3 |
| 2 | Zero-byte boundary drops identity validation | Accepted: identity and digest are always passed | 020 R2-4 |

Non-blocking notes taken: JEV retention cap, telemetry routes, the source-facets fallback (001); the distinction between rewrites between operations and rewrites during one scan (020 A3); retention bounded by the budget, not promised (020 A5).

The round-2 dispositions were not re-audited because the round limit was reached. The implementation review checks them against the code.
