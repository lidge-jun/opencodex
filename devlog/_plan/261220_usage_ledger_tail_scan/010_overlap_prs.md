# 010 Overlap PRs (wp1)

Owner rule (2026-12-20): every assigned item gets a P0/P1/P2 verdict. Landing work goes only to P0, P1 and important provider updates. A P2 lands only if it is already green, current and trivially correct.

| PR | Verdict | Reason | Action |
| --- | --- | --- | --- |
| #9891 fix(history) indexed byte offset | P2, eligible | Green on its exact head, 0 behind dev, one route line plus tests | Terra review MERGE (fails before: 27 pass / 2 fail; after: 29 pass). Squash-merged as `ae4fc06129`. |
| #9631 refactor(usage) log normalization split | P2 | No behavior change, 1,226-line move, 30 behind, only gate checks ran | Deferred with a PR comment; no rebase. |
| #9651 refactor(usage) filter-index contract split | P2 | No behavior change, 30 behind, overlaps the file wp2 edits | Deferred with a PR comment; it rebases onto dev after wp2 lands. |
| #9907 fix(usage) missing image usage vs measured zero (#9899) | P1 | A user-visible wrong number (image_gen shows 0 tokens) | Branch updated, fork CI approved, Terra review of the usage parts. GUI parts are reviewed by L3. It lands before or after wp2, whichever is green first; the other rebases. |
| #9926 client-delivery-live (draft) | P2 | Draft, coordinator-deferred | None. |

## wp1 cycle plan

wp1 closes on recorded verdicts plus the landed P2 PR #9891. #9907 has its own phase (wp4), so its review fix does not hold up wp2. The Terra review of #9907's usage parts returned FIX-FIRST (P1: image usage parsed from non-JSON 2xx bodies, `src/server/images.ts:1064-1072`). A Terra implementer is pushing the content-type gate onto the contributor branch.

## Owner decision (2026-12-20, later)

Being behind dev is not a reason to defer. #9631 and #9651 are brought current (by merging dev in, with no force-push, so lcxhh521 stays the squash author), reviewed by Terra and landed before wp2's implementation. wp2 then builds on the split files. #9907's CI failed on a GUI typecheck error in its own code (`gui/src/components/v2-usage/usage-validation.ts:64`), and a Terra fix is in flight.
