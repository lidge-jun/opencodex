# Codex Account Controls

Account-card controls in `gui/src/components/codex-account-pool-cards.tsx` and
`gui/src/components/codex-account-pool-main-card.tsx` project the account metadata owned by
`src/codex/auth-api.ts`. Management authentication and endpoint ownership remain in
[GUI and management API](gui-and-management-api.md).

## Selection order

Selection order must not be folded into the alias route. `codexAccountPriorities` is routing
metadata that Pool selection consults. It lives in config rather than on `CodexAccount` so the
`__main__` Desktop login can carry one; the alias route's rejection of `__main__` would be wrong here.
The matching CLI in `src/cli/account.ts` is `ocx account priority <provider> <id|main> [<value>]`,
reading the current order when the value is omitted. Ordering invariants live in
[OpenAI account modes](providers/openai-tiers.md).

## Custom usage thresholds

Per-account usage thresholds follow the same sidecar shape: `codexAccountAutoSwitchThresholds` maps
added account ids or `__main__` to 0..100. Account cards expose a custom-threshold toggle without
showing an inherited percentage. Enabling it copies the current global threshold into a fixed
account override through `/api/codex-auth/auto-switch`; that override, including `0`, takes precedence
over later global changes. Disabling it sends `null`, removes the map entry, and restores inheritance
of the current global threshold and subsequent global changes. Quota bars and routing both use the
effective account value so the dashboard drain marker matches runtime.

`gui/src/components/AccountAutoSwitchControl.tsx` keeps account-stable identity across saves,
preserves focus while a write is pending, and reconciles the draft to the persisted override after
acceptance or rejection. Internal keyboard focus movement does not commit a dirty draft; leaving
the control group does. An unrelated global refresh does not overwrite a dirty custom draft.
Mounted coverage lives in `gui/tests/codex-account-pool-pinned-badge.test.tsx`.

## Credits after the usage limit

Upstream keeps serving an account that holds ChatGPT credits at 100% and draws the balance, and
selection only leaves an account on quota after a refusal, so such an account was never moved off
(#6334). Spending is opt-in: `creditCodexAccountIds` lists the accounts, `__main__` included,
allowed to keep serving from credits, and absence means none. Every other account is switched out
at 100% and returns after its reset, so a new account also starts with spending off.
`src/codex/account-credit-use.ts` owns the list and the full-window rule. An unlisted account is
held while a usage window reads 100%: the long window (weekly, or monthly on 30-day plans) only
while its reset is still ahead, the burst window through `isTerminalShortWindow`. A held account
receives no traffic and therefore no new observation, so the reading has to end on its own; a long
window without a reset is not trusted.
Fresh spendable-credit evidence follows the [WHAM credit contract](providers/openai-tiers.md#spendable-codex-credits); included-plan refusal is not a credit-spending veto.

The hold is checked wherever plan exclusion is checked in `src/codex/routing/selection.ts`: the
eligible list (its pool filter and its main branch), `isCodexAccountSelectable`, and
`codexAccountBlockReason`, which reports `credits_off`. `isCodexAccountRotationExcluded` carries
both policies into the two legacy keep-the-active-account fallbacks and the transient-only affinity
check in `src/codex/routing.ts`, so a pool whose accounts are all held selects none instead of
spending. The main login has paths that never reach selection, so `src/codex/auth-context.ts` also
checks it where the main-account hard lock is checked: `assertMainAccountPolicy` throws
`CodexMainAccountCreditsOffError` (a cooldown error, mapped like the hard lock), and
`requestOwnedMainPinState` stops preserving a caller's own main credential. Both read the main
policy quota the lock reads and no plan, because several of those callers may not open the physical
auth file. Listing `__main__` with a fresh spendable balance is an explicit bypass of the hard lock
(see "Main-account hard lock" below); without spendable credits the hard lock refuses first. Both refusals are
policy, not authentication: they keep their own message in `cooldownErrorMessage` and never mark the
login for reauthentication, including when the window fills during the awaited token refresh.

`PUT /api/codex-auth/accounts/credits` writes one account (`{ id, creditsAfterLimit }`, pool
accounts and `__main__`) or the whole list (`{ all }`: on lists `__main__` and every selectable
pool account, off clears it). `ocx account credits openai` exposes explicit one/all on/off scope through
`src/cli/account-policy.ts`, with validated target identities and the same narrow API body. The dashboard control is
`gui/src/components/CodexCreditSpend.tsx`: one global switch in the Codex Auth header beside the
"Codex credits" display switch, derived from the rows (off when none may spend, mixed when some
may, on when all may, matching the quota auto-refresh control), and one switch per account inside
that card's "⋯" disclosure (the main card gets the same disclosure for it). Clicking the global
switch from off or mixed allows every account; from on it clears them all. `CreditsOnBadge`
marks an account allowed to spend, independent of the display switch, which still never changes
routing. Coverage: `tests/codex-integration/codex-credits-after-limit.test.ts`,
`tests/codex-integration/codex-credits-after-limit-main.test.ts` and
`gui/tests/codex-credit-spend.test.tsx`.


## Hard-lock fallback routing

`codexMainAccountHardLockFallback` extends the main-account hard lock: while the lock reads
`blocked` and no Codex account can serve a request, `src/server/responses/main-hard-lock-routing.ts`
rewrites that request to the configured model (plus an optional reasoning effort) before combo
dispatch reads `model`. The rewrite is bounded on every side so it can never widen what the lock
protects:

- `getEligiblePoolAccounts` is consulted under the request model's quota scope whenever canonical
  `openai` is in Pool mode, so "the Pool can serve it" shares the dispatch's own eligibility and
  scoped-cooldown rules. An empty eligible list permits fallback; the lock excludes the main
  account from that list itself. Ultra Fast requests additionally require the sibling's roster
  grant, operator allowlist and usage window eligibility; ordinary requests retain their existing
  model entitlement rules. Coverage: `tests/codex-integration/codex-ultrafast-hard-lock-interplay.test.ts`.
- Direct does not consult stored Pool accounts. Fallback applies only when the original source
  route's credential ownership selects stored-main substitution, or the caller's bearer and
  effective workspace match the currently observed main credential. Caller-owned checks wait
  boundedly for pending startup policy binding, then recheck identity and the blocked state before
  rewriting. Other callers retain their native route; a missing caller bearer keeps its normal
  authentication refusal.
- Only bare Codex-native selectors qualify. Provider-qualified rows, combos, account namespaces
  (including `nativeAlias` combos), compaction triggers (except the routed-session side reroute
  below), shadow-intercepted helper calls and policy routes name their own destination on purpose, and Luna Reserve keeps its own admission. A
  Codex-native fallback target (bare `gpt-*` or canonical `openai/gpt-*`) never applies — rerouting
  to the same blocked route would re-enter the refusal, so the honest behavior is the refusal.
- Rewritten turns mark a credential-domain rewrite, strip foreign reasoning ciphertext, preserve
  the caller's inbound selector for API-key scope checks and `requestedModel` logging (including
  combo fallback targets), and do not overwrite the session lane's remembered combo.
- A malformed section (blank or padded model, undeclared effort) disables the reroute entirely —
  the same disable-don't-widen reading as the compaction override — while the load and write
  boundaries report the malformation. The lock's own refusal behavior is untouched either way.
- Before rewriting, concrete targets resolve against the current configuration through the
  shared chosen-target check. Unavailable targets and qualified selectors that only reach the
  terminal default provider retain the source lock's refusal. Bare default targets, declared
  slash-containing model ids, configured combos and policy profiles keep their ordinary routing
  semantics; policies retain request-evidence evaluation at dispatch preparation.
- A stale blocking reading gets the same one fresh usage read a refusal gets before it may reroute
  (Direct: the caller's own bearer through the proof's `refusalCaller`; Pool: the proxy-owned read,
  bounded by the usage request timeout). Ownership, the blocked state and pool eligibility are rechecked
  after that await with no further await before the rewrite. For account-gated models the "Pool can serve
  it" answer counts only eligible accounts entitled to the model (the snapshot authentication uses, never
  reading main's own credential); unknown entitlement keeps every eligible account. An account holding a
  current observed refusal of the exact model is not counted unless it is the operator's explicit pin:
  automatic Pool selection will not resend to it, so with every unpinned account refused the fallback applies.

### Native side requests of routed sessions

While the lock reads `blocked`, Codex still sends native side requests during a session the user moved
to a routed model: the pre-turn compaction on the previous model after a mid-thread switch, and a
`compactionRouting` destination that is itself native. `src/server/responses/hard-lock-session-provenance.ts`
records, per caller (admitted principal, or the loopback lineage scope of an unidentified local caller)
and per own thread, the selection of the last turn with affirmative user or spawned-child provenance
(turn metadata `request_kind: "turn"` with `thread_source: "user"`, or a `collab_spawn` child; per-frame
metadata on WebSocket). A concrete routed selector of at most 512 UTF-8 bytes retains its model name.
Native and unproven selections retain only their kind, sequence and timestamp. A newer unproven
selection supersedes the previous route. Helper turns and side requests leave the record alone.
The record is process-local, bounded (2048 threads, 6 hours) and never persisted; a
request whose metadata is malformed, disagrees between copies or names another thread than its headers
is not captured.

`src/server/responses/hard-lock-side-reroute.ts` runs in `request-prepare.ts` before the bare-model combo
recall (#3891) and in `compact.ts` after `applyCompactionRoutingOverride`. A request with an affirmative
compaction marker (`compaction_trigger`, turn metadata `request_kind: "compaction"`, or `/responses/compact`)
whose own thread has a current `routed` record is rewritten to that selector through
`applyMainHardLockFallbackOverride` with an explicit target, so every bound above still applies (blocked
lock, Pool eligibility or Direct caller ownership, bare native selectors only, fallback-policy hop
admission). The configured fallback applies only when the proven selector no longer resolves; a policy
refusal is returned as is. A `native` record, a missing or foreign record, a request matched by an enabled
shadow intercept, or a request without a marker keeps the refusal. The rewrite carries a compaction
override built by `compactionRerouteOverride` (original source selector, recalled source combo, target
combo), so identity, ciphertext stripping and the credential-domain rewrite follow the existing
cross-provider compaction path, and `requestedModel` logs the conversation's own selector. A pre-turn
compaction after a native-to-routed switch with no earlier routed turn on that thread is not inferred: it
keeps the `usage_limit_reached` refusal, which current Codex clients retry on the newly selected model.
Coverage: `tests/codex-integration/main-account-hard-lock-side-reroute.test.ts`.

The same reroute covers an auto-review request (`x-openai-subagent: guardian` or `thread_source:
"guardian_review"`), a review or compact maintenance agent (`x-openai-subagent: review | compact`) and a
helper feature thread (`thread_source` `thread_title`, `ambient_suggestions` or `composer_predictions`;
other sources, including the user-facing side chat and automations, are no marker). Metadata naming an
ordinary turn (`user`, `subagent`) outranks the connection-level `x-openai-subagent` header. These follow the record of the thread that started them when they name a parent
(`x-codex-parent-thread-id` or metadata `parent_thread_id`), else their own thread, and carry only the
hard-lock override (they are rewritten turns, not compactions). Memory requests carry no thread identity
and missing, malformed or unknown metadata is no marker, so neither is rerouted. A spawned child running
a native model is never rewritten: its wire cannot show whether the model came from the roster or from
an explicit request. Instead, `src/server/responses/hard-lock-roster-guidance.ts` leaves native rows out
of the injected subagent roster guidance (`subagentModels`, `subagentModelFallback`, a native
`injectionModel`) that Pool selection cannot serve under that model's quota scope (rows pinned to a
non-main account always stay) for a routed request while the lock blocks, so agents pick
routed children; a routed child's own turns record `routed` for its thread. A native
`default_subagent_model` the operator configured stays unchanged. Coverage:
`tests/codex-integration/main-account-hard-lock-side-reroute-subagents.test.ts`.

Codex's built-in web search (`/v1/alpha/search`) copies bytes to the ChatGPT search endpoint whenever a
forward provider exists, so the lock refuses it too. `src/server/hard-lock-search.ts` runs when that relay
is refused with `CodexMainAccountHardLockError`: if the search's own thread (from the turn metadata the
request carries) has a `routed` record, the search model is not account-qualified, and the operator named
a ready non-OpenAI `webSearchSidecar` backend, the search is served by that backend through the existing
alpha-search fallback (never a backend the operator did not name). Otherwise the refusal stays. The search
request carries a copy of its turn's user metadata, so this path only reads provenance and never records a
selection. The vision sidecar's backend is explicit as well and has no named alternative when `openai` is
chosen, so it keeps the lock behavior. Coverage: `tests/codex-integration/main-account-hard-lock-side-reroute-search.test.ts`.

The dashboard row mirrors the shadow-call row: the model pick, the effort and the switch each
save immediately, and the switch writes `enabled: false` — a remembered pause that keeps the
model — rather than clearing it. Settings projection stays beside the hard-lock keys in
`src/server/management/config-routes.ts`. Writes live in `src/server/management/config-routes.ts`; `null` clears the section. Coverage:
`tests/codex-integration/main-account-hard-lock-fallback-routing.test.ts` and the fallback cases in
`tests/config/settings-main-account-hard-lock.test.ts` plus
`gui/tests/main-account-hard-lock-setting.test.tsx`. Startup-binding rechecks are covered by
`tests/codex-integration/main-account-policy-binding-wait.test.ts`.

## Stored-account authentication policy

Exact pool selectors also honor the credits-after-limit policy. `pool-credit-policy.ts` reads cached usage and configured plan metadata without credential I/O. Authentication checks before and after credential acquisition; provider overrides, materialization and recovery rechecks retain the live policy privately by context identity. `createCodexAuthDispatchGuard` rechecks live credit policy at HTTP and Responses WebSocket dispatch after pacing or retry backoff, alongside the independent Reserve guard. A policy refusal releases unused probes and never quarantines a valid credential. Coverage: `tests/codex-integration/codex-pool-credit-policy.test.ts`.

`src/providers/openai-sidecar-credit.ts` carries the resolved stored-account policy into direct vision and search sends. Every physical helper send, including reset and 429 replays, rechecks the live policy before contacting the provider. The alpha/search relay uses the same callback and returns a reset-bound 429 on refusal. Optional helpers return a policy error without recording a connection failure; an unused probe is released. Caller-owned Direct authentication and native-main policy remain separate. Coverage: `tests/codex-integration/codex-sidecar-credit-policy.test.ts`.
## Pool-only policy (#7410)

`codexPool.poolOnly` (default off) keeps automatic Pool resolution off native main. The single decision is
`codexAccountUnusableReason` in `src/codex/account-usability.ts`, which reports `pool_only` for `__main__` whenever the
policy is on, unless the caller sets `explicitAccountSelector`. Every selector, preview and recovery path that already
consults usability (`src/codex/routing/selection.ts`, `src/codex/routing.ts` preserve paths, subagent fallback in
`src/codex/subagent-model-fallback.ts`, the request-prepare preview) therefore agrees without its own branch; only an
account-qualified subagent route passes `explicitAccountSelector`. `resolveCodexAuthContext` in `src/codex/auth-context.ts` adds
the paths that never reach selection: it skips request-owned main pin preservation, stored-main discovery and main
entitlement reads, both caller-main fallbacks (no candidate, stored-account cooldown) and the no-candidate main policy
check, and refuses with `CodexPoolAuthenticationError` if any selector still names main. Fixed selectors (an exact account,
`__main__`, Reserve) and Direct mode stay outside the policy: their selection options and `isCodexAuthContextUsable` for a
`fixedAccount` main-pool context pass `explicitAccountSelector`. `src/sidecar/auth.ts` (web-search and vision login presence)
gets no opt-out, so main alone counts as no Codex login under the policy. Paused, duplicate-main, entitlement and cooldown checks are
unchanged, and the policy never makes an ineligible stored account usable. Coverage:
`tests/codex-integration/codex-pool-only-policy.test.ts`; `tests/codex-integration/codex-pool-caller-fallback-policy.test.ts`
keeps the default-mode fallbacks.
## Hard-lock refusal read

`resolveCodexAuthContext` (`src/codex/auth-context.ts`) catches a `CodexMainAccountHardLockError` and asks
`refreshMainHardLockBeforeRefusal` (`src/codex/auth-api/main-hard-lock-refusal-read.ts`) for one fresh
usage read before refusing (#8113). The read runs only when the blocking usage was last measured more
than 60 s ago (`getMainPolicyUsageObservedAt` in `src/codex/quota.ts`: the oldest per-window measurement time among the
windows the reading retains; only a measured percentage renews its own window, never credits, reset metadata or
another window, and a reading restored from disk has none, so it counts as stale). Every main usage read
(refusal read, passed-reset recheck, recovery sweep) shares one flight per main identity and credential
generation (`src/codex/auth-api/main-usage-read-flight.ts`): a caller joins an in-flight same-key read before
its own pacing or lease checks, otherwise claims the key synchronously, runs its guards and reads or releases.
Each main identity gets at most one refusal read per minute, remembered per identity so switching logins
cannot reset it. Usage-query backoff skips it; a paused or reauthentication-required main and native-main
maintenance skip only the proxy-owned read, because a caller-owned read never uses the stored login. The read
is passive: it never sets or clears the reauthentication quarantine. If the fresh reading
no longer blocks, the request is resolved once more; otherwise the original refusal stands.
A refusal on the proxy-owned main credential reads through the recovery probe under the native-main claim,
always with paced usage scheduling so a failure or `Retry-After` defers the next read in Direct mode too.
A caller-owned main request (caller-owned Direct, or a request-scoped main bearer in Pool) never reads the
physical credential: it reads with its own bearer and publishes only while that bearer still HMAC-matches the
observed main credential and its `MainQuotaDispatch` proof is still live, which also fences credential commits
that advance the mutation epoch before the observed credential changes, and it takes a quota dispatch sequence so a response
older than a published dispatch never overwrites it. Publishing an older sequence does not move that fence backwards. A Team response that reports credits without an amount uses the same workspace-balance fill as the main probe, then rechecks those fences before publishing. If that response omits its plan, the fill uses the plan on this bearer or the plan already published in this process, and does not read the login file. That fallback plan is not copied into the object quota parsing reads. An explicit plan in the response is left unchanged. An explicit stored-account selection is proxy-owned whatever bearer
arrived. Coverage:
`tests/codex-integration/main-account-hard-lock-refusal-read.test.ts` and the startup restore cases in
`tests/codex-integration/main-account-hard-lock-auth.test.ts`.

## Main-account hard lock

`src/cli/system-settings-main-hard-lock.ts` parses the `ocx system settings` threshold and
per-window unlock/resume options. Unlock and resume are sent alone; the CLI reads the same
proxy's settings after a write and reports requested windows that it cannot verify.

`src/codex/main-account-hard-lock.ts` judges each governing window on its own: the 5h window and the weekly
window (monthly only on a monthly-only account) each block at their threshold, 98% by default for both
(integers 80-100, short <= long). The status reports every window (`windows[]`: `ready`, `blocked`, `unknown`,
`reset-passed`, `unlocked`, with `period` and `unlockedBy`). The lock is an observed admission policy: it keeps
the main account short of its upstream limit as far as observations allow, and concurrent requests between
observations can still reach the limit.

- A window whose own known reset has passed is `reset-passed`: its old reading describes a closed window, so it no
  longer blocks, and `recheck` asks for a fresh read. `assertMainAccountPolicy` signals the recovery worker through
  a core-owned slot at most once per passed reset and base interval; `runMainAccountHardLockRecovery({ immediate })`
  then reads once per passed reset without the local backoff or first-hold interval, still honouring server
  backoff, identity fencing, pause, quarantine, maintenance and the native-main lease. A failed read leaves the
  window admitting and later attempts follow the normal backoff. The worker kicks once after
  `waitForMainAccountPolicyBinding()` so a reading restored from disk whose reset passed while OpenCodex was down
  is read promptly; nothing reads the stored login before startup binds the main identity. A missing reset is not
  a passed one: the window keeps blocking until fresh evidence arrives, and fresh evidence still beats the clock
  while a reset lies ahead (#7312).
- Use-remaining (`codexUseRemainingQuotaAccountIds` with `__main__`) and credits-after-limit with a fresh spendable
  balance are explicit bypasses of this local lock (`unlockedBy`), not raised thresholds; the credits-off guard
  stays separate.
- "Use until 100% for this window": `PUT /api/settings` with `codexMainAccountHardLockUnlock` (short, long or both,
  sent alone; `codexMainAccountHardLockResume` undoes it) adds an unlock held in process memory by the leaf module
  `src/codex/main-account-hard-lock-override.ts` (route: `src/server/management/main-hard-lock-unlock-route.ts`). It
  is bound to the observed main identity and the window's reset instance; an unknown reset is first learned with
  one fresh read (and when `creditCodexAccountIds` includes `__main__` without a fresh spendable balance, unlock
  also triggers that same paced read), else the unlock is bounded by the window's minimum length (5h, 7 days, 28 days) and pins the
  first reset observed for its own window. It ends at that reset, when the main identity changes, when a different
  reset is observed for its window (attributed by declared window duration from every main WHAM, header and
  Business group spend-limit observation, under the writer fence, independent of usage values), or when OpenCodex
  restarts. A reading without a reset suspends it. Nothing is persisted, so an ended unlock cannot come back.
- Main credit-spending refresh across unlock and 100% refusal: when `creditCodexAccountIds` includes `__main__`,
  `resolveCodexAuthContext` applies the same shared-flight, 60 s per-identity paced WHAM read to
  `CodexMainAccountCreditsOffError` (for example after unlocking or disabling the 98% lock when live headers reach
  100% without a fresh credit balance) and to `CodexMainAccountHardLockError` even when usage headers are `< 60 s`
  old, whenever credit evidence is missing, expired past `CODEX_CREDITS_FRESHNESS_MS`, incomplete, or
  `creditObservationUnavailable`; fresh (`<= 5 min`) explicit negative verdicts and explicit non-unavailable
  retractions keep refusing without re-reading. Enabling `creditsAfterLimit` on `__main__` via
  `PUT /api/codex-auth/accounts/credits` clears stale non-credit hard-lock recovery backoff and kicks one tracked
  passive refresh when main is already at or above its limit without fresh spendable credits. Background recovery in
  `src/codex/auth-api/pool-mode-gate.ts` also renews credits at three minutes while a 98%-99% window relies on
  `unlockedBy: "credits"`, does not wait behind the first-hold delay when credit discovery is needed, and does not
  let an older non-credit hard-lock backoff delay newly opted-in credit discovery.
- Invalid hand-edited lock settings (non-boolean flag, thresholds outside 80-100 or reversed) are reported in load
  diagnostics and as `mainAccountHardLock.configIssues` in `GET /api/settings` instead of silently reverting.

Coverage: `tests/codex-integration/main-account-hard-lock-release.test.ts`, `main-account-hard-lock-override.test.ts`,
`main-account-hard-lock-release-recovery.test.ts`, `main-account-hard-lock-fallback-fresh-read.test.ts`,
`main-account-unlock-credits.test.ts` and
`tests/config/main-account-hard-lock-config-issues.test.ts`.
## Hard-lock refusal presentation

The main-account hard-lock refusal reports the blocking windows and their observed usage, thresholds and reset times without account identifiers. A missing reset receives a 60-second retry hint without a predicted reset. The request mode determines the available remedies, and a fresh refusal-time usage read updates the reported windows. Messages clients receive the same local guidance as an Anthropic `rate_limit_error`; Responses clients receive `usage_limit_reached`. An in-process marker identifies the final refusal in request logs; the Responses body logger records it on EOF, leaving cancellation and read failures to their own outcomes.


The account snapshot in `src/codex/auth-api/account-list.ts` exposes `ultraFast.allowed` from the configured allowlist and optional `ultraFast.models` from cached, confirmed account roster evidence. An absent models field means unobserved; this display projection never grants dispatch and performs no roster fetch or token refresh.
