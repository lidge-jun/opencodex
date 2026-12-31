# Generic OAuth Account Pool

Muse's in-band quota evidence follows the serving credential and its per-account incarnation independently of the operator's selection; selection still fences an in-flight publication. The physical-send and reset contracts are described in [Providers and adapters](../providers-and-adapters.md).

## Conversation affinity

`src/oauth/generic-session-affinity.ts` owns opt-in generic-pool conversation bindings. Provider-local
`oauthAccountFailover.sessionAffinity: "conversation"` requires proactive enablement; it does not
change reactive failover activation. Bindings are scoped to configuration home, provider and caller
principal, store only a hashed session key, account ID and selection receipt, and expire after 24 idle
hours within a process-wide 2,000-entry bound. Pause, reauth, model/family ineligibility and persisted
selection-revision changes release them. Cross-process revisions are checked on every lookup.
For `google-antigravity` a binding is kept per quota family (`gem`, `cla`) with the family-less key
as a read fallback, so a conversation alternating Gemini and Claude keeps one account per family. Each bind therefore writes two entries per session (the family key and the family-less key), and both count toward the 2,000-entry cap.
`src/oauth/session-affinity-key.ts` supplies the existing client-thread/header/cache-key precedence
for both generic and Anthropic callers; shared Desktop cache cohorts do not establish identity.

`src/oauth/pool-settings-capability.ts` restricts [reset-near-weighted](reset-near-weighted.md) to Codex and built-in
Anthropic pool settings. Generic pool writes using that value return HTTP 400.

`src/server/responses/request-transport.ts` admits every automatic generic affinity-mode choice
without persisting an active-account change, including new/unkeyed sessions and failovers. The
operator's saved selection/revision fences queued sends independently of each conversation's serving
snapshot and credential generation. An unchanged selection with a renewed credential re-resolves
that same account; a changed selection follows the operator. Off-active 401 refresh remains bound
to the sent account. Admitted replacements rebind; affinity hits do not advance round-robin.
Fill-first has a bounded process-local cursor and prefers below-threshold alternatives without
moving the persisted selection. Kiro capacity retains wait/refusal semantics. Codex and Anthropic
are excluded. `tests/oauth/generic-session-affinity.test.ts` and
`tests/server/server-generic-oauth-affinity.test.ts` exercise these boundaries with synthetic accounts.

`src/types/provider.ts` declares the optional `sessionAffinity` mode; omission keeps existing behavior. The OAuth provider table lives in `src/oauth/provider-table.ts` and remains exported from `src/oauth/index.ts`.

## Credential storage

Under the auth lock, `src/oauth/store.ts` normalizes only usable accounts for routing.
`src/oauth/store-fields.ts` keeps unknown provider entries, account-set fields, unreadable rows
and per-account and token extensions for the write. The stable account ID binds extensions to
their owner across refresh and selection. This includes unknown keys within provider token
metadata and per-model fields on a validated Microsoft 365 roster, matched by account and
model ID. Removing a row retains the relative order of readable and unreadable survivors.
Pause evidence and credential proof extensions remain bound to their own revisions.
Legacy flat extensions move into the credential.
Validation still owns known fields, including rejected request prompts and headers.
Logout drops the account and its extensions and scrubs its provider from the downgrade backup.
If the selected row is unreadable, a fallback used by this reader leaves the stored choice and
its revisions intact on unrelated writes. Selection changes and routing policy revisions, including
a pause that promotes another account, publish their own choice and revision. Removing a row
advances the revision even when every remaining row is unreadable. A surviving opaque
selection keeps its account ID and moves its selection markers to the new revision.
Unreadable siblings survive the last usable account's logout. Deleting the entire provider slot
removes its whole section.

Both this store and the [Codex pool](codex-pool-token-lifecycle.md) read the original bytes
through `src/local-credentials/store-document.ts`. The [state format guard](../state-formats.md#stores-in-a-newer-format)
checks the root version and minimum reader before recovery. A newer format stays untouched
even on explicit login. Reads create no backup. Writers refuse I/O
errors, unsupported JSON roots and changes to the bytes before atomic replacement. Only an
explicit login can replace undecodable or syntactically broken JSON. It first saves the exact
bytes in a private, exclusive `.invalid-*` file and registers the path in an owned home.
Backup or registration failure stops replacement. See `tests/oauth/oauth-store-preservation.test.ts`.

## Refresh token safety

Refreshes follow the [credential refresh protocol](credential-refresh.md). What this pool adds:

- **Retries inside one refresh.** `xai`, `grok-legacy-oauth` and `cursor` repeat a request only after HTTP 429.
- **Deadline.** A Kimi refresh stops after 30 seconds, headers and body together.
- **Missing refresh token.** A ChatGPT refresh response without a refresh token, or with an empty
  one, keeps the stored token.
- **Copilot.** A new `ghr_` token is recorded before the Copilot token exchange. If that exchange fails, the
  account is stored with an empty access token and `expires: 0`, and the next refresh completes it. Account
  health does not ask for a login while the saved token can still be refreshed.
- **Client answer.** A stale refresh, which lost its turn to another owner, answers HTTP 503 with
  `Retry-After: 1` when a Responses request resolves its first credential or refreshes after a 401,
  also when that 401 came from its first Copilot Auto negotiation. Later in the request, a stale
  refresh at dispatch answers 502. A failed account rotation usually keeps the original refusal, and
  a stream that has started ends with `response.failed`.
- **Lock wait.** One attempt to save a refreshed token waits up to 35 seconds for the `auth.json` lock, longer
  than the 30 seconds after which a dead process's lock is taken over, and the protocol repeats it. Other `auth.json` writes wait 5 seconds for the lock.

`tests/oauth/oauth-refresh-token-loss.test.ts` covers these rules against a loopback token server.

## Combo sibling probes

Antigravity sibling discovery passes its root/cache authority through `src/oauth/index.ts` to
generic refresh dispatch. `src/oauth/refresh-lock.ts` connects each provider to the protocol. `src/oauth/refresh-intent.ts` owns the `auth.json` file lock and reads the intent files of older releases. After the locks are acquired and newer credentials are adopted,
stale discovery stops before the token request without marking the account for reauthentication.
A rotation already dispatched still persists its result under the existing credential CAS.

When the [home fence](../home-lease.md#taking-over-and-the-writer-epoch) refuses a rotated credential, the successor
stays in its [recovery record](credential-refresh.md#home-lease) and only the save is repeated.
A replacement wins. The next start can finish the save from that record. Only if the record could not be written either
does the credential exist in memory alone, and then the end of the process can require a new login.

An independent consumer sharing a discovery-cancelled flight releases its waiter permit before
one new resolution attempt. Callers carrying discovery authority keep the cancellation; unknown
stale outcomes, including post-dispatch uncertainty, never receive this automatic retry.

Antigravity model routing in `src/oauth/generic-account-failover.ts` ranks siblings by configured strategy or family headroom only within the best readiness/model-support tier. A known omission stays excluded, and unknown support stays usable. Reactive model-404 rotation excludes accounts already attempted in the request and prefers positive support before unknown support without changing account-wide auth or cooldown state.

Antigravity round-robin runs one ring per quota family: `genericPoolKey(provider, family)` in `src/oauth/pool-kernel.ts` keys the ring, and `preferredInitialAccount`, `noteGenericPoolSelection`, the model-listing reroute and reactive rotation all read the same model- and exhaustion-filtered candidate list, so the committed pick matches the peeked one and a Gemini request never advances the Claude ring. After the model-listing filter, `preferKiroModelSupport` drops accounts whose family quota is known to be spent unless every listing account is spent; unknown quota counts as headroom. A manual selection seeds the provider ring and both family rings through `seedGenericPoolSelection`, and `reconcilePoolRotationState` treats `generic:<provider>:<family>` keys as part of their provider. `tests/adapters/google/antigravity-account-roster.test.ts` covers the rings, the per-family affinity and the exhaustion filter.

`src/server/responses/core-combo.ts` asks `src/oauth/generic-account-failover.ts` whether a refused
account has an eligible sibling before cooling the whole target. This probe records the refused
account's cooldown but passes `commit: false`, so it only peeks at a round-robin pool. An unsent
sibling does not consume a sticky turn. Dispatching callers retain the default committed pick.
`tests/oauth/generic-oauth-combo-account-cooldown.test.ts` covers this distinction.

## Spent siblings

Reactive rotation (`rotateGenericOAuthAccountOnRefusal`) and `hasEligibleGenericOAuthFailoverTarget` drop a sibling that `isAccountSpentForRotation` in `src/oauth/account-quota-rank.ts` reports as spent before any strategy picks, so a refused request returns the limit instead of retrying on an account already at 100%. A spent window with a future reset is authoritative until that reset; a spent reading without a reset time counts only while it is at most 30 minutes old, and an unmeasured account stays a target. Ranking and exhaustion checks ignore every window whose reset time has passed. First-attempt round-robin and fill-first prefer an unspent account and fall back to a spent one only when nothing else is eligible. `tests/oauth/generic-oauth-exhausted-sibling.test.ts` covers every strategy.

## Account diagnostics

`GET /api/oauth/accounts/diagnostics?provider=<id>` (`src/server/management/account-diagnostics-routes.ts`, loaded on demand by `src/server/management-api.ts`) explains why each account of one OAuth login can or cannot serve now. It runs inside `runPassiveReadSync`, so the credential-store read neither hardens, publishes nor backs up anything. Each row carries the account id, `active`, `paused`, `needsReauth`, `eligible`, `eligibleModels`, `lastRefresh`, `cooldownUntil`, `inFlight` and, for Kiro with `maxConcurrentPerAccount`, `atCapacity`; never an email, label, organization or credential field. `ocx inspect accounts --provider <id>` (`src/cli/inspect-accounts.ts`) prints it.

Eligibility reuses the selection readers, once per quota family a known model has: Anthropic instances ask their routing (`getEligibleAnthropicAccounts`, grouped by `anthropicModelFamily`), generic pools ask `eligibleFailoverAccounts` with the model's quota family, and Antigravity additionally drops a model its account roster is known to omit (`antigravityAccountModelSupport` reads the credential generation at most once per account, and not at all without roster or denial evidence). A Kiro account holding as many leases as `maxConcurrentPerAccount` is not eligible. Other OAuth providers count an account eligible when it is neither paused nor flagged for reauthentication. The model list is the discovered catalog, else the configured `models`; with neither, `eligibleModels` is `null`. With a known list, `eligible` means at least one model is eligible. `cooldownUntil` is the account-wide hold (`genericAccountCooldownUntil` or the Anthropic health snapshot); family-scoped holds show up as models missing from `eligibleModels`.

`lastRefresh` comes from `src/oauth/refresh-outcomes.ts`. The generic, xAI and Anthropic refresh paths in `src/oauth/index.ts` wrap their upstream refresh call in `observeOAuthRefresh`, which records the time and outcome per config home, login slot, account and login incarnation (the `loginId`, else `addedAt` for legacy rows, taken from the same account row the dispatched credential was read from, with the config home fixed at that moment), keeping at most 1024 entries. A login that replaces the account before, during or after the refresh therefore never inherits the old credential's result. A failure is reduced to a fixed reason (`rejected`, `upstream_error`, `network`, `timeout`, `aborted`, `error`) plus an HTTP status read from `status`, `statusCode` or `httpStatus`; no error text is kept. The record is process-local, so a restart reports `null`. `tests/server/account-diagnostics-routes.test.ts` covers the row fields, cooldown and family exclusion, the Antigravity roster and Kiro capacity cases, refresh recording through `refreshGenericAccountWithLock`, the scoping and bound, the passive read, and the absence of credential fields.

## Unified pool contract, circuit states and shared UI controls

Anthropic OAuth policy scoring in `src/routing/health.ts` resolves candidate model aliases with the dispatcher's model-resolution rules before matching routes and family limits, and evaluates accounts against the same instance and credential eligibility rules as `src/oauth/anthropic-routing.ts`. A strict route limits the check to its declared accounts. With fallback enabled, an available account elsewhere in that instance can serve when no declared account is eligible. One eligible account without a hold clears this pool signal. Account-wide cooldowns on every eligible account exclude the candidate. If all are held and coverage depends on a model-family limit or a temporary rate pause, the pool reports soft avoidance. With no health samples, the profile applies its unknown-health policy. With samples, the multiplier affects the total only when the health weight is positive. The signal carries the latest contributing deadline and is recomputed on each evaluation. On the Responses path, exhausting the policy profile before dispatch returns HTTP 404 without `Retry-After`. For a cooldown refusal during Anthropic pool dispatch, `Retry-After` uses the earliest account-availability deadline across accounts the route can use: each account's availability deadline is the latest expiry among its active holds (after all holds on that account expire), and `Retry-After` takes the earliest of those deadlines across the accounts.

`isPoolKernelActive` in `src/oauth/pool-kernel.ts` (re-exported by `src/providers/account-pool/unified-pool-contract.ts`) defaults `pool.kernel` to active unless explicitly set to `false`. All generic OAuth providers therefore honor configured non-quota strategies (`round-robin`, `fill-first`, `reset-first`, `sticky-cache`, and Kiro's `least-loaded`) out of the box without requiring manual `pool.kernel: true`; explicit `pool.kernel: false` remains reversible and reports `inert: true`.

`src/providers/account-pool/circuit-state.ts` derives each account’s circuit state (`closed`, `open`, `half-open`). The Codex roster reads its cooldown and soft-avoid deadlines through this module without loading the cross-provider collectors.

`src/providers/account-pool/unified-pool-contract.ts` aggregates circuit states across Codex, Anthropic OAuth, Generic OAuth, API-key pools, and Mistral Vibe (ACP) profile pools (`kind: "vibe-acp"`), validates API-key pool strategy (`apiKeyPoolStrategy`) and `cacheAffinity` (`auto`, `session`, `turn`, `off`) on `/api/pool/settings` (`kind: "api-key"`), and supplies `nonCodexLivePoolHealthEvidence` to `src/routing/health.ts` so policy routing honors live cooldowns across providers, including live per-account Meta Muse 429 observations (`deriveServerMuseLimitObservationsByAccount`) and Vibe profile cooldowns. `POST /api/oauth/accounts/clear-cooldown` lifts account-wide and family-scoped cooldowns for both Anthropic OAuth instances and Generic OAuth providers through their respective pool clear operations. For Muse, `clearGenericAccountCooldown` also suppresses retained observations up to the clear time. Later requests can open the circuit again.

`src/oauth/health.ts` projects the circuit and health label from one cooldown snapshot. For Meta Muse, the roster uses the same snapshot of retained 429 observations and stored cooldowns as its pool map. Paused accounts and accounts awaiting reauthentication retain inline 429 evidence but stay outside the pool map and routing aggregate. A manual clear retires the observation for both projections. A reauthentication label takes precedence over the cooldown label while an account-wide or family hold still appears as an open or half-open circuit.

Shared GUI controls live in `gui/src/components/pool/` (`AccountPoolBar.tsx`, `AccountRowActions.tsx`, `CircuitBreakerPill.tsx`) backed by the 12-locale `gui/src/i18n/unified-pool-copy.ts`. `ProviderAuthPanel.tsx` wires `AccountPoolBar` for every Generic OAuth provider and multi-API-key provider, wires `AccountRowActions` / `CircuitBreakerPill` for live cooldown clearing, and omits the duplicate `AccountQuotaTable` above `CodexAccountPool` so `#codex-set` and `Providers → OpenAI` share one canonical Codex pool surface. `AnthropicAccountPoolSettings.tsx` displays configured model routes and `routesError` diagnostics with a `Clear routes` action. Each provider remains a completely separate provider with its own account type and hooks preserved.

Regression coverage: `tests/providers/unified-pool-contract.test.ts`, `tests/routing/routing-health-multi-provider-cooldown.test.ts`, `tests/server/account-pool-management-api.test.ts`, and `gui/tests/unified-pool-ui.test.tsx`.
