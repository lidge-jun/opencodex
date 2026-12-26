# Anthropic Account Thresholds

`src/oauth/anthropic-account-threshold.ts` resolves `ProviderAccount.autoSwitchThresholdOverride`
against its instance's `anthropicAccountPool.autoSwitchThreshold` (default 80). Stored integers 0..100 survive
refresh, re-login and restart. Missing/null inherits; malformed disk values normalize to absent.
`setAnthropicAccountThreshold` in `src/oauth/store.ts` serializes writes with pause, refresh and
deletion and advances selection revision when policy changes. Account deletion removes it.
The required-instance resolver reads Pool 2's provider-local block; it never
inherits the primary pool's configured value. Legacy entrypoints retain primary
semantics. The store's required-instance setter publishes policy events with the
actual provider, including when both pools have the same stored account ID.
`src/server/responses/request-transport.ts` re-evaluates Anthropic selection after a revision
conflict during credential resolution, with or without a model route, before physical dispatch.
The policy-only post-persistence signal runs before the generic selection event and carries exact
previous/current revisions. A pending one-shot manual choice may adopt the new revision only while
it still owns the previous one; this fences old automatic proposals without silently discarding
operator intent. Ordinary selection publications clear stale ownership, including A→B→A and
same-account revision replacement.

Management reads and writes resolve Anthropic OAuth eligibility through the same configured-or-
built-in provider definition, so a separately persisted account store remains editable when the
explicit provider row is absent. A successful write returns its validated committed override and
derived effective value directly; it never re-reads a newer concurrent mutation into the response.

`src/oauth/anthropic-routing.ts` compares quota and fill-first source/candidates against each
account's effective threshold, and narrows unbound `round-robin` new-session placements through
`roundRobinPlacementCandidates` (shared by both `pickUnboundStrategyAccount` peek and
`commitAnthropicSelectionRouting` commit for `reason === "round-robin"`, so the ring rotates evenly
across headroom candidates without starving siblings). Zero disables usage-driven switching and
round-robin threshold filtering for that account, including the weekly five-hour exhaustion guard.
Unknown source usage does not force a switch, and unknown usage counts as headroom for round-robin
placement. Existing reset-aware last-good normalization remains the freshness authority. Known
below-threshold candidates are preferred; unknown and all-drained sets retain the legacy
ranking/fallback (for `round-robin`, building the candidate base in tiers: model-and-window-available,
then window-available when the model filter leaves none, then all eligible accounts only when the
window filter also leaves none, before applying the threshold headroom preference to that base). Thresholds are preferences, not exclusions: model routes do not widen merely because
candidates are drained. Manual/affinity and identity-less RR/fill-first priorities remain subject to
the requested model's shared/family exhaustion evidence; unrelated family windows cannot displace
them. Failover alternates (`pickAlternateAnthropicAccount`) keep plain ring order under
`round-robin`, and `reset-near-weighted` keeps its own fixed cutoffs. With pooling disabled,
reactive recovery ignores stored policy.
Pause, reauthentication, cooldown and credential admission continue to take precedence over zero.

> Decision record: [ADR-6014](../decisions/ADR-6014-anthropic-account-threshold.md)

## Selection order

`ProviderAccount.priority` is the second account-owned policy on the same row: an integer
-100..100, higher used earlier, with the default 0 stored as absence. It shares the Codex value
contract (`parseAccountPriority` in `src/oauth/pool-kernel.ts`) and the Codex tier function
(`selectPriorityTier`), so the two pools cannot drift on what an order means.
`setAnthropicAccountPriorityForInstance` in `src/oauth/store.ts` writes it under the auth-store
lock and publishes the same routing-policy transition as a threshold write.
`PUT /api/oauth/accounts/priority` (`src/server/management/anthropic-account-priority.ts`) is
the only writer; account-list DTOs carry the normalized `priority`.

`preferredTier` in `src/oauth/anthropic-routing.ts` narrows an already-eligible candidate list to
the highest tier that still has an account under its own effective threshold, then leaves the
configured strategy to choose inside it. It applies to every unbound pick and every recovery
alternate. Four boundaries hold:

- an unordered pool returns the list unchanged, so no pick changes until an order is stored;
- a session bound by affinity and a one-dispatch manual choice are resolved before it runs;
- a strict model route already declares its account order and is not re-tiered;
- a disabled pool ignores the order, as it ignores every other pool policy.

A manual choice is one dispatch, as before: once it is spent the order decides again, so under
round-robin a manually chosen lower-tier account is not held for the rest of its `stickyLimit`.
The pool-off rule covers 429 recovery too, matching how stored thresholds behave there.

When every tier is drained the unordered list is used, which keeps the legacy ranking and
fallback. Covered by `tests/adapters/anthropic/anthropic-account-priority.test.ts`.

Model-scoped weekly evidence follows the [family admission contract](anthropic-account-pool.md#family-weekly-admission).
The configured quota window still determines the shared usage preference, with the requested
family's weekly counter also contributing to that preference. Numeric all-drained fallback
continues to exist; a fresh explicit upstream family rejection excludes only that family.
