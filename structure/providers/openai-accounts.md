# OpenAI Account Identity And Pool Operations

How OpenAI accounts are migrated, identified, and rotated once the account modes in
[OpenAI provider account modes](openai-tiers.md) are configured: wire identity, store concurrency,
pool plan exclusions and ordering, quota observations, and account-bound thread and file
retention.

## Migration and restore

Current configs use `openaiProviderTierVersion: 2`. Startup projects shipped v1 Direct/Multi
configs into one canonical `providers.openai` row, absorbs the legacy account-selection intent into
`codexAccountMode`, removes legacy public provider rows, and maps a legacy default to `openai`.
A marker-1 config containing neither Codex-forward row preserves that absence.

Known `openai-multi/<model>` selected ids are rewritten to bare ids in disabled/subagent/injection,
shadow, sidecar, Claude model/tier, and model-map destination fields. Rewritten arrays are
deduplicated in stable order; unrelated providers, API-key ids, and unknown passthrough fields are
not rewritten. Conflicting provider context caps keep the lower positive value with path-only
warnings.

Before the first v2 projection, opencodex creates a mode-0600, no-replace byte snapshot:

```sh
cp ~/.opencodex/config.json.pre-openai-tiers-v2.bak ~/.opencodex/config.json
```

The historical v1 backup is never overwritten. Restoring the v2 backup intentionally restores the
shipped v1 shape; the next startup re-migrates to the same marker-2 bytes.

A pre-existing snapshot that differs from the current config is classified before anything is written
(`src/config/openai-tier-backup.ts` `classifyOpenAiTierBackup`, re-exported through the `src/config.ts` facade): a snapshot that parses as a valid pre-migration (v1)
config is a user-intentional rollback point and is copied to a unique
`config.json.pre-openai-tiers-v1-rollback.<timestamp>.bak` path before startup retries the v2
migration backup; a snapshot that is unparseable or already tier-v2 is stale and is replaced with a
warning. The distinction matters because silently discarding a rollback point is destructive, while
preserving a stale one would block every later migration.

## Model and wire identity

[Pool installation identity](codex-installation-identity.md) is stable per account and OpenCodex home. Account-list rows retain each registered `slotId` and `slotKind`; optional `upstreamAccountKey` is a versioned HMAC of the ChatGPT account ID and user claim under the local administrator token. Native identity comes from the owned observation without passive credential reads; missing or conflicting claims omit the key, the native key needs one token that claims both the matching account and the user (an `auth.json` `account_id` alone, or account and user claims split across the ID and access tokens, omit it), Pool rows need the access token's matching account claim, and token rotation changes it. No raw identity or credential is serialized.
The optional [native reasoning retention policy](../transports/native-reasoning-retention.md#runtime-boundary) can permit reasoning ciphertext forwarding across a known model or account change on the same canonical ChatGPT destination. It does not change account selection, entitlement, cache isolation, continuation-id ownership or uploaded-file retention; cross-account acceptance is not guaranteed.

Native Spark membership and its model-specific request/tool exceptions are removed; the shared
[catalog retirement policy](../catalog.md#shared-catalog) preserves historical user selections.

- `openai` exposes one group of bare native Codex ids in Pool and Direct. Changing mode does not
  change catalog, selected, requested, or wire model identity.
- `openai-apikey` exposes namespaced API rows. Its trusted catalog contains `gpt-5.5`, `gpt-5.6`,
  Sol/Terra/Luna, and the three corresponding Pro variants. No generic `gpt-5.6-pro` alias exists.
- The Daybreak selector on Codex login and the API-key Daybreak alias use separate credential routes.
  On Codex login the confirmed account roster must grant the selector and list the concrete model
  with `daybreak_blue`. The optional `providers.openai.codexDaybreakModel` pins that exact model.
  Otherwise use the newest eligible numeric GPT version. Sol wins a same-version tie over Astra,
  Terra and Luna. The API key must allow both selector and concrete model. Before each physical
  send, including retries, current credential and roster evidence must still authorize the prepared Blue model.
  Native-main roster reads are bearer-specific; a late result for a replaced token cannot publish over the current roster.
- Account-gated native rows use each account's authenticated Codex `/models` roster as the
  availability authority. Pool selection excludes accounts whose confirmed roster omits the model;
  selector rows are generated only for the mapped entitled account. The bare row uses any eligible
  account in Pool mode but only main-account evidence in Direct mode; a Direct turn independently
  checks the forwarded caller credential, or stored main when an admission bearer is substituted.
  Pool refusals cover only checked rosters; inconclusive omissions fail closed without establishing denial.
  If an entitled account receives the exact pre-stream unsupported-model 400, opencodex invalidates
  that account's roster and permits at most seven additional same-account sends, re-confirming the
  exact rejection and fresh grant before each later send; otherwise ordinary eligible-account
  failover applies.

- The account-gated set is `gpt-daybreak-blue-latest` and `gpt-6-astra-minor`. Neither has a shipped catalog row, so roster absence is the only evidence available for either. Astra Minor borrows `gpt-6-astra` capability metadata for catalog rows only; it has no wire normalization, so a request goes upstream as `gpt-6-astra-minor`. `cachedAvailableAccountGatedNativeModels` ignores a cached grant when the stored credential identity differs. An unreadable credential leaves that grant in place, because the read cannot separate a deleted account from a transient miss. Coverage: `tests/codex-integration/codex-entitlement-identity-read-fence.test.ts`.

- The flagship roster that lists unconditionally is `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`,
  `gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6.2-sol`, `gpt-6.2-astra` and `gpt-6.3-astra` (Sol and Luna added 2026-09-23 from a
  live roster probe; https://openai.com/index/introducing-gpt-6-sol-and-luna/; 6.1 Sol added
  2026-09-30 and 6.1 Terra on 2026-10-27 from openai/codex models.json). None is gated, and all are native-main
  drain sentinels. Roster-absence ordering stays scoped to the first four (`ENTITLEMENT_PREFERRED_NATIVE_OPENAI_MODELS`); every registered ungated native also learns exact upstream unsupported-model refusals, including configured and discovered models.

- The always-visible flagships (`gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-6-astra`)
  use the same rosters with the opposite polarity, and are never gated on them. Only a CONFIRMED
  DENIAL counts: `cachedDeniedCodexAccountIdsForModel` reads rosters discovery already gathered,
  synchronously and with no upstream fetch on the request path, and `getEligiblePoolAccounts` drops
  those accounts ahead of the priority tier. If that would leave no candidate the full list is
  restored, so evidence can never remove a model the way a fail-closed gate would (#3022). Unknown,
  unconfirmed, expired and too-old-client rosters stay unknown and change nothing; a grant under any
  client version clears a denial recorded under another. Roster absence stays an ordering hint, and the
  bounded alternate-account retry on an exact unsupported-model 400 remains the safety net (#4768).
  A cached roster lives five minutes and nothing on the flagship request path refetches it, so the
  roster alone left that evidence absent for most requests and both ordering rules became the
  identity function — the pool then selected on quota, which is #4906. The refusal itself is
  therefore the second source: an exact pre-stream unsupported-model 400 from a Pool account is
  recorded per (account, model) in `src/codex/observed-model-denials.ts` and unioned into
  `cachedDeniedCodexAccountIdsForModel`. It is confirmed, authenticated evidence, never a plan
  name and never remaining quota. An accepted refusal invalidates that account's cached rosters; rejected old-generation evidence does not. Invalidation also advances the account's pending-flight generation: earlier fetches cannot be joined or republish cached grants, but remain in the concurrency budget until they settle. Invalidated results return unconfirmed with no model or capability grants, including when a sibling fetch delays snapshot assembly. Snapshot validation rejects retired evidence after invalidation, replacement or eviction; weak references track the exact result objects without retaining account history. Flight fences retire when no fetch remains; a post-invalidation fetch can publish a later grant. Refusal evidence is bounded and retained for six hours, and a later
  confirmed roster grant for the same pair outranks it, it is cleared when that account successfully serves
  that model, and it is discarded when the account's credential identity changes. Main-pool success clears and refusal records require the captured dispatch to remain live. Recording is
  scoped to registered ungated natives, so an unrelated 400 cannot steer routing. Newer models
  never infer denial from roster absence. Final automatic auth selection rechecks exact refusals
  with `observedOnly` and returns a model-availability 400 before sending to a still-refused account.
  Explicit selectors and manual pins remain authoritative. Expiry, credential replacement, a later grant or success restores selection. Eligible candidates prefer no observed refusal, then roster presence, Daybreak recency, included credits and priority, in that order.
  Detection reads the model upstream actually named rather than rebuilding the sentence from
  `route.modelId`, because `prepareCodexDaybreakWire` resolves Daybreak to
  the selected credential's concrete wire model before dispatch; comparing against the route model alone never matched for the
  one wire-normalized account-gated model, which disabled both its alternate-account retry and its
  same-account ladder.
  `getEligiblePoolAccounts` is not the only door, so `preferModelEntitledAccount` applies the same
  evidence to an already-active shared cursor: the replacement is drawn from the eligible list, the
  active account is returned unchanged when no entitled alternative exists, and the correction is
  request-scoped and never persisted, so the operator's cursor is unchanged for the next request.
  An operator's manual pin is exempt: evidence orders the pool's own discretion and never overrules
  an explicit selection, and because `selectPriorityTier` reads the pin to lower the tier ceiling,
  filtering it out beforehand would re-enable the tiers the operator excluded rather than merely
  demote the account. Eligibility itself is untouched — `isCodexAccountSelectable` remains the sole
  authority for pause, plan exclusion, quota cooldown and avoidance, soft avoidance, refresh cooling
  and usability, and `codexAccountBlockReason` still reports which of those guards fired.

- For `gpt-daybreak-blue-latest`, send the chosen model with `access_programs.cyber=daybreak_blue`.
  Log the wire model, upstream-reported model and observed program separately.
  Use streaming synthetic `/responses` compaction and return the opaque encrypted item intact.
  The optional `prompt_cache_retention` hint is removed on this route because Daybreak's
  authenticated catalog does not advertise it and upstream rejects it before execution.

> Decision record: [ADR-0087](../decisions/ADR-0087-model-and-wire-identity.md)

> Decision record: [ADR-0088](../decisions/ADR-0088-model-and-wire-identity.md)
- The two GPT-5.6 surfaces advertise different windows on purpose. API rows use 1,050,000
  context with 922,000 max input. Codex-login rows default to the live catalog 272,000
  (auto-compact 244,800) and rise to ChatGPT's 872,000 / 784,800 ceiling when the user turns
  the long-context switch on (aligned with GPT-6.x and live `/backend-api/codex/models`).

  A Codex-login `context_window` is a spending budget, not a label: Codex fills
  `context_window * effective_context_window_percent` (95% by default, codex-rs
  `turn_context.rs`). Advertising 1,050,000 there spent 997,500 and blew past the ceiling. The
  872,000 opt-in yields an 828,400-token budget, staying well inside the measured backend limit
  (921,508 accepted / 922,013 refused, `devlog/_fin/260817_native_gpt56_1m_context/`).
- `*-pro` selected ids rewrite to the base wire id with `reasoning.mode: "pro"`; request logs,
  usage, model visibility, subagent state, and injection state retain the selected virtual id.
- Compact preserves provider/selected identity but sends the base model without a reasoning object.

## Process-local affinity diagnostics

Provider debug capture includes one `[ocx:codex:affinity]` record for each canonical ChatGPT
forward response before account-model retry selection. The record compares only an explicit safe
header-name allowlist. Values are represented by size buckets and 12-character HMAC equality tags
under a random process-local key; raw credentials, account ids, attestation values, thread/session
ids, turn metadata, and request bodies never enter the record. Known top-level turn-metadata fields
use the same process-local tags, while unknown fields contribute only a count. Oversized values are
classified without hashing. The diagnostic is observational: it cannot strip headers, retry,
switch accounts, reset threads, or mutate affinity.

> Decision record: [ADR-0089](../decisions/ADR-0089-process-local-affinity-diagnostics.md)

## Idle-window steering

`codexPool.startIdleWindows` is an optional boolean that defaults to `false`. When it is `true`,
`src/codex/routing/idle-window.ts` may steer a new unbound real request after conversation and
family affinity have been checked. An explicit account pin and manual account preference take
precedence. Independent model quota scopes are excluded. The selection does not move the shared
active cursor, and normal strategy selection continues for other conversations.

An account is eligible only when its observed short quota is exactly 0%, its short window is
explicitly 18,000 seconds, the observation is no older than five minutes, and the observed reset
is within 60 seconds of `observation + 5h`. The synchronous process-local reservation prevents
duplicate selection of the same window. Its deadline is at least five hours and one minute after
selection; an observation after that deadline is required before that account can be steered again. The reservation
map is cleared on proxy restart and has no disk persistence.

This is request steering only. It sends no synthetic request and starts no timer. The ordinary
strategy path remains responsible for subsequent unbound selections.

## Account identity and store concurrency

Pool mode needs stable public names and a store that survives concurrent refresh:

- Public selectors are generated per account; the main login's selector is `main`, collision-suffixed
  if that name is taken, and it maps to the config-only sentinel `@main`, which sits outside the
  pool-account id grammar (`src/codex/account-namespaces.ts`, `src/codex/account-namespace-match.ts`).
  Selectors must not collide with provider or combo ids. The CLI's `auto` account control word is
  resolved after exact stored account ids, so a legacy account with that id remains selectable
  rather than invoking the control action; `ocx account clear` skips selector resolution entirely
  and always clears the selection. A user alias is display metadata; routing consults
  credential identity, never the alias.
- The credential store is generation-guarded and refresh-locked (`src/codex/account-store.ts`): a
  refresh persists only if the generation it started from still holds, and a lost race raises a
  generation-conflict error instead of overwriting the newer credential. Once upstream has answered, the old refresh token is spent, so a busy config lock or publication fence never ends that refresh. `src/codex/rotated-credential-commit.ts` retries the commit with jittered asynchronous waits until it settles, and every attempt reloads the store under the lock and rechecks the generation. Until then the refresh keeps its grant lock and its in-process entry, so no caller in this process sends the spent token. Callers stop waiting after 55 seconds, or at once when the commit has already waited 25, with the retryable `CodexCredentialRefreshLockTimeoutError`. When a refresh returns the same access token, the record keeps the generation that introduced it in the optional `accessTokenGeneration` field, so `src/codex/plan-from-token.ts` does not treat the old JWT as newer than a WHAM-observed plan. Accounts that joined the refresh are stored in the same write, or by the same refresh before it ends if they joined later, a forced refresh reports its outcome only after the commit, and shutdown waits for the commit inside its existing deadline. The pending credential exists only in this process: if the process exits first, or another process reclaims the grant lock after 60 seconds, the account can need a new login. `tests/codex-integration/codex-account-store-commit-contention.test.ts` covers this.
  A [home lease](../home-lease.md#taking-over-and-the-writer-epoch) refusal stops the exchange before rotation. After rotation it ends the caller's wait while the refresh keeps the successor and retries only the save.
  The lock is held and released by file identity rather than by path. A lock that exists but is
  not yet readable counts as held until it ages past the stale window, because its owner creates
  the file and writes its metadata as two steps, and a holder deletes the lock only while the
  path still resolves to the file it created. If descriptor identity is unavailable or unusable,
  release leaves the path for stale-lock recovery. Path-probe errors preserve the callback outcome; confirmed-owner unlink errors other than `ENOENT` still propagate. The stat/unlink pair is not an atomic
  compare-and-delete against non-cooperating writers. Cooperating acquisition, stale reclamation and release serialize inside the synchronous config-mutation transaction, released before the async callback. Release keeps its descriptor open through identity comparison and any unlink, then closes it. Failed metadata writes remove only a matching owned path after successful coordination; unknown identity, failed probes or unavailable coordination retain the path for stale recovery.

## Sidecars, management, and UI

`src/codex/auth-api/account-selection.ts` commits manual active-account and pin changes against
the latest config under the mutation coordinator. Re-selecting the same account and explicitly
clearing selection retain their command intent; unrelated saved fields remain untouched. Both
the live roster and the current persisted roster must admit a selected account. Removed, paused,
or validation-pending targets are rejected before changing routing. Confirmed publication precedes
live selection/baseline adoption and affinity reset; an unavailable saved config leaves prior routing
intact. A post-publication bookkeeping failure adopts only a strictly verified matching selection.

The desktop restart adapter uses [Windows process ownership and installation membership](../runtime.md#codex-desktop-process-membership), independently of Pool/Direct credential selection.

HTTP/SSE, Responses WebSocket, compact, images, search, and vision resolve the same account mode.
There is one mode-aware `openai` forward sidecar candidate; `openai-apikey` is not a ChatGPT-forward
sidecar candidate and cannot hide a failed Codex credential with separately billed API usage.

`src/server/audio-upstream.ts` uses the same selection for standalone transcription. Explicit
native Direct auth remains caller-owned; proxy-key-only Direct claims stored main before
materialization, replacing both bearer and account identity exclusively from that credential.
Credential OWNERSHIP is decided by provenance, not by the shape of the bearer. Initial and
recovery previews and shared-state selection projections retain the caller-owned read fence;
`src/codex/routing/selection.ts` delegates main quarantine/grant eligibility to the canonical
`src/codex/account-usability.ts` checks instead of reading a refresh grant independently. The Claude Messages
ingress attaches the stored native-main credential to a translated turn so forward sidecars stay
reachable, and that credential is indistinguishable from a caller's own by inspection. It is never
request-scoped: a translated Claude turn resolves through Pool selection like any other, so native
main keeps its health, quarantine and refresh-and-classify handling. Only a bearer the client
itself supplied is caller-owned and exempt from stored state.
Both synchronous and asynchronous stored-main substitution in `src/codex/auth-context.ts` remove a caller account header before copying the stored identity; an absent stored account ID leaves no account header. Authentication refusal types and responses live in `src/codex/auth-context-errors.ts` and remain re-exported by the resolver. Caller-owned native Direct authentication retains its existing passthrough behavior.
Plain-main HTTP and WebSocket Responses refresh `__main__` only on the canonical OpenAI forward provider when the sent bearer and effective workspace match the main credential already observed under native ownership, the same equality rule used by the hard lock. `src/codex/auth-context.ts` captures a process-local dispatch proof after materialization; `src/server/responses/passthrough-delivery.ts` captures the response-arrival proof before any awaited body classification and retains it for that response's header publication; it and `src/server/responses/core-codex-account.ts` recheck credential/identity generations before publishing. The dispatch also captures the process-wide credential mutation epoch; any OpenCodex-owned credential publication, including native main refresh or same-account reauth before a new quota credential observation, rejects an older dispatch. Publications for other credentials conservatively drop the main update as well. Same-account token rotation and A→B→A changes reject old responses; Each WebSocket observer renews the live dispatch object with every captured fence unchanged, retains that copy across frames, and claims it on every invocation before checking liveness. A later observer starts unclaimed, so its failed-upgrade HTTP fallback can publish even if the prior WS attempt observed quota. This process-local claim belongs to one physical attempt and prevents plain-main HTTP publication even when a downstream stream wrapper replaces the Response; response markers remain an additional guard, including separately marked pre-response prelude projections (4xx refusals and 502/504 gateway failures). Prelude headers remain available to Pool replay; real HTTP fallback responses still publish through HTTP delivery. An operator-granted HTTP replacement gets a new unclaimed dispatch object with every captured credential and config fence copied unchanged; the failed WS observer retains the old object. Caller-owned requests acquire no physical-main read or Pool health state.
`src/providers/openai-sidecar.ts` releases quota-probe ownership on every
materialization or usability failure before transferring a resolved context to its caller.
Audio reports one terminal upstream outcome after validating the response body; redirects remain
neutral and client/shutdown cancellation does not manufacture an account failure.

External voice reconnects restrict provider selection as well as exact account selection to the
original call binding. Credential acquisition accepts a cancellation signal; post-resolution
materialization checks cancellation before returning ownership. Connectivity-only WebSocket
completion is neutral: HTTP 101 does not prove inference or quota recovery, and a normal close
may follow a protocol error. Explicit transport errors/timeouts settle once during cleanup.

`resolveCallerOwnedOpenAiSidecar` in `src/providers/openai-sidecar.ts` is the one Pool-mode path
that forwards the caller's own credential: a native voice join for a call the client created itself
(`existingCall`) can only be joined by that login. It reuses the Direct passthrough — explicit bearer
whose claim matches `chatgpt-account-id`, never an admission secret — so matched-main hard-lock and
credits refusals surface instead of a Pool detour, and no Pool outcome is recorded. Coverage:
`tests/server/server-live-existing-call.test.ts` and
`tests/codex-integration/main-account-hard-lock-auth.test.ts`.

The dashboard presents one OpenAI Codex card with accessible Pool/Direct controls and a separate,
unchanged API-key card. `PATCH /api/providers?name=openai` persists exactly one
`codexAccountMode`, clears affinity/quota cache, primes only when entering Pool, and does not refresh
the model catalog or restart the proxy. Codex Auth shows an option-aware Pool/Direct banner, while
Models always shows one bare OpenAI group. Disabled or absent canonical `openai` state can be
restored from the Accounts picker or Codex Auth through gated recovery: missing rows are created
from the canonical preset, disabled canonical rows are re-enabled without replacing saved mode or
model settings, and noncanonical `openai` rows never receive that recovery path.

Account listing and explicit refresh report each slot’s `circuitState` from its cooldown and soft-avoid deadlines. They return stored pool accounts without creating a missing native `CODEX_HOME`; an unchecked main observation leaves credential/reauth state unchanged. When the native home is accessible, `GET /api/codex-auth/accounts?refresh=1` treats missing main credentials, HTTP 401 responses with a known terminal code, unrecognized HTTP 401 responses when the access token is not verifiably live, and allowlisted terminal 403 responses as `needsReauth`; successful refresh clears the runtime mark.
Generic quota permission failures remain non-terminal; missing-home fallback requires proven absence, so non-directory homes, dangling links, and parent directories that cannot be traversed still fail closed for both default and explicit home paths. Native-profile context resolution validates OpenCodex storage before the native home, so unsafe storage fails closed even when that home is absent; credential operations retain their strict claim requirements.

`src/codex/chatgpt-refresh-failure.ts` classifies token-endpoint failures for both stored-pool
and native-main refresh. Exact structured terminal codes apply only to authentication-error
statuses; HTTP 429/5xx and malformed responses remain transient. Description-only OAuth 400
compatibility never overrides a structured code. Endpoint diagnostics contain fixed outcome, HTTP
status, an allowlisted code and (pool only) the account's durable `p<hex6>` label, never descriptions
or credential material. Pool refresh errors keep that status/code without changing cooldown class. Upstream outcome recording lives in `src/codex/routing/upstream-outcome.ts` and remains exported from the routing facade. `mapCodexAuthContextErrorToResponse` in `src/server/responses/codex-auth-error.ts` marks only ordinary account-cooldown Responses with process-local provenance; combo reconstruction preserves it under the [combo cooldown contract](../transports/responses-failover.md#single-target-cooldown-retry-ownership). This limits restated account delays at target recording without changing account admission, quota health, probe ownership, client Retry-After or any hard-lock, credit, Reserve or transient policy.
Once a stored-pool record carries the persisted terminal verdict (`lastCodexValidationTerminal`
with a failed status), `auth-api/pool-quota-probe.ts` answers passive quota reads with that
`refresh_failed` reauthentication result instead of spending the dead grant again. Passive reads
are GET listings including `?refresh=1`, dashboard quota polls, priming, and recovery probes. An
explicit `POST /api/codex-auth/accounts/refresh` from any principal, a post-reset readback, and
source-linked credentials still probe, but none of them sends a refused grant again (see
[Codex pool token lifecycle](codex-pool-token-lifecycle.md)). A completed validation clears
the verdict. A new credential does too, unless it keeps the access token that upstream rejected. The token guardian's pool sweep (`src/oauth/token-guardian.ts`) skips those records
with the same source-linked exemption instead of re-posting the grant every backoff window.

A native-main refusal is stored by physical auth path and refresh-grant fingerprint in a bounded
process-local set (64 oldest-first entries). Ordinary quarantine clears and successful usage polls
do not erase it; replacement grants are independently usable, and returning to a refused profile
retains its refusal until process restart or bounded eviction. Both selection and automatic
materialization refuse a matching grant. Each stored-main usability check derives rejection,
grant availability and liveness from one physical snapshot, after the request read fences. Late failures publish only after snapshot/cancellation
checks; downstream callers do not recreate account-wide quarantine. The account DTO checks and
projects refusal under native-profile ownership, and typed selection causes drive sign-in guidance.

Canonical forwarding alone can apply the optional client-output safety-buffering hint filter;
API-key and custom forward destinations preserve their metadata. See [Responses transport](../transports/responses.md).

Listener startup diagnostics follow [the runtime lifecycle contract](../runtime.md#lifecycle); malformed optional listener blocks follow [config loading](../config.md#config-surface).

## Native-main refresh cancellation

`src/codex/main-account.ts` takes the CODEX_HOME exclusive claim, then the
per-grant refresh file lock. Caller cancellation can stop either wait and is
checked before the token exchange starts. Once started, the exchange observes
only the refresh's own 30-second timeout: success rotates and retires the old
refresh token, so cancellation cannot discard the only live grant. Both locks
await the callback through completion, including publication; aborting their wait signal does not release the acquired locks.
Successful refresh publishes access and refresh tokens and advances the credential mutation epoch before clearing
grant rejection and applicable reauth quarantine, then throws the caller's abort reason if cancelled.
Snapshot and identity checks still refuse to overwrite an external auth writer, including when the caller also cancelled.
If publication is refused after an exchange, the active request alone receives the new access token, or throws its abort reason if the caller cancelled. The other writer's auth.json stays intact, the exchanged grant is not stored, and the old grant keeps its rejection status (#2999).
Same-identity device reauth obtains a new login grant and keeps its pre-publication fence.

`observedMainAccountPlan` returns the cached process plan and does not itself read the login file. `getMainAccountPlan()` can fill that cache from the login file. Replacing the login for the same account leaves the earlier plan in place; a different-account transition clears it. Caller-owned use is the [hard-lock refusal read](../codex-account-controls.md#hard-lock-refusal-read).

## Pool login policy and cancellation

For ChatGPT/Codex pool logins, `codexAuthMethod` applies at proxy startup. With `"device-only"`, `src/codex/auth-api/login-flow.ts` forces a device grant and returns `authMethod: "device-only"`. `src/cli/account-auth.ts` attempts to cancel that flow when the caller supplies `--code` or requests a JSON wait without `--no-wait`. The policy covers only pool login.
The pool poller requires success for its exact flow id and receives that flow's credential through the OAuth lifecycle callback. The login runs with `persistToStore: false`, so the separate generic `chatgpt` login in `auth.json` is not replaced and is never used as the pool account's credential. Automatic OAuth cleanup retains that exact outcome while the pool login is starting or pending. It rechecks ownership immediately before writing. Pool cancellation remains available through identity and eligibility checks, including after OAuth settles. After publication starts, cancellation is refused while the catalog result settles.

## Native-main refresh ownership

`src/codex/native-main-refresh-mode.ts` selects the refresh owner. Auto uses Codex 0.130.0 or newer, resolved by `src/codex/runtime.ts`.
Codex mode starts a short-lived `codex -c model_provider="openai" app-server` and calls `getAuthStatus` with `includeToken` and `refreshToken`.
OpenCodex uses the returned bearer for that request, writes nothing and does not reread auth.json after refresh: keyring mode deletes it.

With no file credential, every lookup reads the current login with `refreshToken: false`; an expiring or explicitly rejected bearer requests refresh.
Only home-scoped expiry metadata survives the lookup. Logout, account switches and unavailable reads cannot reuse an earlier bearer; a weak association gives the exact immutable RPC result its owned quota writer, home and credential generation without retaining the result or token.
Each keyring RPC answer is authoritative for its lookup: a withheld token makes that materialization unavailable, while a later answer can use even the same bearer. No keyring refusal registry, bearer fingerprint history or permanent refusal survives; already-materialized requests can finish without a physical-send recheck. File-backed grant rejection stays unchanged.
An unreachable binary, unchanged rejected bearer or expired bearer is transient. A non-ChatGPT or missing login answers an ordinary lookup as an observed absence, while a rejected-token or file-locked refresh still reports it transiently. Read-only lookups honor caller cancellation.
Actual refresh runs on its independent 30-second timeout so Codex can save its grant. Both paths pin CODEX_HOME and hold its exclusive claim; home and identity-generation changes reject a delayed observation.
Only file-backed refresh has a local grant fingerprint lock; keyring claim deadlines are transient. `"opencodex"`, missing or old Codex keeps the guarded writer.

Fileless Pool and stored-Direct requests discover the current identity before selection or quota policy, even when prior expiry metadata is usable or the previous account is hard-locked; the selected token is revalidated before dispatch.
A discovery failure is retained as the request's own classified cause for an empty candidacy and for the exact `__main__` selector alike, rather than degrading to a blanket unavailability refusal. It stays evidence only while the credential remains unverifiable: a credential recovered while model-entitlement resolution is in flight is re-checked live, so an already-healthy login answers with the current selection outcome instead of the stale probe error. `src/codex/account-lifecycle.ts` applies the same identity transition to a validated owned RPC as to an owned file read: a changed account purges prior runtime/quota state and retires its writers, while unchanged or ambiguous identity preserves its quota policy and ambiguous identity cannot clear reauth quarantine. On the first owned observation after restart, `src/codex/quota.ts` discards legacy main quota only when a valid retained policy tag proves a different account; matching, missing or invalid tags retain their restrictions, and other accounts remain untouched. Startup, drain, caller-owned credential and Pool manual-pause fences remain; async stored-Direct materialization, including audio, uses the same resolver, while synchronous readers remain file-only.
Account-card metadata, initial Pool quota priming and idle main-quota recovery also use the owned keyring login. `src/codex/auth-api/main-account-probe.ts` obtains an absent-file credential under the runtime lease before taking WHAM's shared claim; recovery reuses its exact prepared result. The handoff must still match the current home, identity writer, bearer HMAC and credential generation, and auth.json must remain absent. Copies, credential ABA, a changed home, a later file credential and stale responses cannot publish quota or reset-recovery proof; an invalid handoff cannot overwrite current credential presence. Verified RPC identity is retained instead of erased by a missing-file reconciliation. A confirmed current-home logout/refusal reports credential absence, while transport uncertainty preserves the prior observation; request error classification is unchanged. Passive preparation and WHAM reads preserve traffic quarantine and manual pause; explicit refresh retains its existing recovery meaning. `tests/codex-integration/main-account-credit-renewal.test.ts` and `tests/codex-integration/native-main-refresh-mode.test.ts` cover these boundaries. Armed test-home guards prevent auto-spawn; `ocx doctor` prints the active mode and reason. Retaining the last complete login while Codex rewrites the file is [native-main login retention](native-main-login-retention.md).

## Preserve signed-in quota

The opt-in preference that spends other pool accounts before the signed-in identity is
described in [`openai-signed-in-preservation.md`](openai-signed-in-preservation.md).

## Manual account pause and resume

Manual pause/resume in `src/codex/auth-api/account-pause-group.ts` resolves existing native-main
and pool entries by the full ChatGPT account/workspace id and normalized email. Matching entries
share the operation; equal emails in different workspaces and different members of one workspace
remain independent. Missing identity evidence never links entries. Main's ID and access tokens must
agree on both workspace and member email; a disagreement returns 503. Main discovery, group publication
and config persistence hold native-main admission and, when the home exists, the cross-process
shared claim. Main reads use the claim's pinned auth path and bounded regular-file reader. A positively
absent home or valid API-key-only envelope has no ChatGPT main identity: Pool-only grouping proceeds,
and main remains independently addressable by id. An inaccessible existing home, busy claim, malformed
credentials, or unreadable/nonregular/oversized auth file returns 503 before any group publication.
All matching exclusions are set before active-account reconciliation, so a duplicate cannot be the fallback.
The persisted format remains `pausedCodexAccountIds`; routing performs no extra identity reads.
Automatic quota-protection and bulk-exhaustion policies retain their existing per-entry decisions.

## Automatic pool plan exclusions

`src/codex/routing/selection.ts` applies optional `codexPool.excludedPlans` to both candidate selection and existing active/affined accounts. An all-excluded pool returns no automatic candidate, including preview and configured-account fallback. Native main remains exempt and unknown plans remain eligible. Explicit account-qualified routes retain pause, credential and entitlement checks while bypassing only this automatic policy.

`src/codex/auth-api/account-list.ts` projects `selectionExcludedReason: "plan_excluded"` and `selectionExcludedPlan` from the routing config, even when a newer display-only WHAM plan could not be persisted. The dashboard and account CLI show the policy reason separately from credential health; renewal clears the derived fields. The automatic next-session action and badge are omitted for excluded rows.
Paginated and migration-capable history follows the [authoritative writer contract](../codex-home.md#paginated-history-writer-boundary); this document adds no independent writer guarantee.

The [explicit model-capability contract](../config.md#explicit-per-model-capability-declarations) preserves operator declarations through provider storage and catalog capture; it does not infer upstream capability or change this surface's routing behavior.

Exact [model input declarations](../config.md#explicit-per-model-capability-declarations) now feed text-only eligibility and catalog hints; existing image-description/omission handling consumes them before the main upstream send.

Provider-scoped approval reviewer settings are projected by the [catalog owner](../catalog.md#provider-scoped-approval-reviewer); this surface retains its existing routing, transport and account-selection behavior.

## Context relay ownership

`src/codex/context-owner.ts` records which account actually served a root session, taken from the
final materialized outbound headers of an accepted model attempt, after refresh and failover.
Entries are bounded, process-local and expiring, and are keyed by the admission principal that
`src/server/auth-cors.ts` mints for the matched opencodex API key, plus the destination and the
root session. Two keys therefore cannot observe or overwrite each other's ownership even when both
resolve to one ChatGPT workspace, and rotating a key mints a new principal instead of inheriting
the previous holder's sessions. `resolveContextPrincipal` resolves that principal from the opencodex API key the request
presents, on both the recording and the relay path so the two agree. A remote bind supplies it
through admission. A loopback bind admits without reading a token, so the key is resolved from the
request only for a loopback admission; this adds identity where the caller volunteered it rather
than admitting anyone new, and changes neither admission nor which credential goes upstream. The
built-in loopback injection cannot carry that header, so the relay is unavailable through the
default Codex integration and refuses instead of inferring an owner. Making loopback callers
identifiable is an open maintainer decision, not a gap to be closed by relaxing the refusal.

A workspace id identifies an organization, so an entry also binds the stable user claim carried by
the accepted credential. That claim is read without signature verification, which is why upstream
acceptance stays the evidence: a credential proving a different user does not continue the session,
conflicting claims are never recorded, and an entry with no proven user continues only for the
exact accepted credential. Conflicting observations stay ambiguous, and ambiguous, unknown,
expired, evicted or restart-lost ownership fails closed before account selection or upstream I/O.

`src/server/context-history.ts` relays the native history and notes endpoints under one deadline
that starts on route entry, before the body is read and before credential selection, so an
unfinished body cannot hold an admitted turn. Client cancellation and deadline expiry are reported
separately, nothing is dispatched upstream after either, and notes writes are never retried.

Context relay dispatch rechecks the native experimental opt-in after body and credential waits.
A disabled gate prevents upstream dispatch even when the request entered while enabled. Final
materialized headers pass the proxy-credential exclusion check before owner matching.

## Display-only Codex credits

The credits module beside `src/codex/quota-types.ts` retains validated WHAM credits only in process memory. Main publication uses the current credential and physical ChatGPT account identity; pool publication uses the captured writer's `quotaHistoryIdentity` and a live credential generation, including credits-only responses. Omitted credits retain the observation; null or unusable credits clear it. Identity mismatch or removal retires it, without a TTL or disk hydration.

`src/codex/auth-api/account-list.ts` exposes optional `credits` only when `showCodexCredits === true` and the current identity has an observation. Decimal balances remain strings. Boolean flags and approximate local/cloud message ranges are allowlisted. The main and pool probes share the [WHAM group balance fallback](openai-tiers.md#spendable-codex-credits) with quota parsing. The display cache stays in process memory and serves the account DTO. The [config surface](../config.md#config-surface) owns the display switch.

## Quota history publication identity

`src/codex/account-store.ts` assigns each explicit pool credential publication a private random `quotaHistoryIdentity`. Same-account token refresh preserves it, including each alias record's own identity; replacement or deletion retires it. A refresh CAS with a changed upstream account identity rotates the tag and does not propagate that changed identity to old aliases. Credential-only projections omit this metadata.

`capturePoolQuotaWriter` captures the exact dispatched access/account pair and generation. Legacy identity initialization rechecks under the credential mutation lock, persists metadata without advancing credential generation or mutation epoch, and fails to no optional evidence on read/lock/write errors. Append admission uses the captured generation and tag; history retention compares the tag across ordinary refresh. Native main is excluded from this pool proof. These interfaces supply the bounded observation layer; the identity alone is neither a quota sample nor proof of capacity.

## Low-quota protection

`src/codex/quota.ts` sends accepted usage observations through `src/codex/low-quota-observer.ts`; credits-only updates never replay carried usage into protection, and pool WHAM/header observations reach the policy only after raw percentages pass validation and the captured credential writer is still live; clamped display bars and responses from retired credentials cannot authorize a pause. The pool-account-only [configuration policy](../config.md#codex-pool-low-quota-protection) pauses live selection immediately, defers a bounded config save, and deduplicates account/window notices. Manual resume is respected across every qualifying window already active for that account until recovery or a new reset episode. Native main keeps its separate per-window hard lock. Each server registration owns a bounded status ledger; its authenticated management route exposes only its own account ids. The default alert is a log line plus a `logged` event; the opt-in `actions.desktop` sink in `src/codex/low-quota-desktop-notifier.ts` hands the notice, labelled only by the account's pseudonymous log label, to the host's OS notifier. A pool response that could not capture a writer at dispatch (credential already replaced, or the store unreadable) fails closed the same way: its snapshot still refreshes the display cache, but it never authorizes a policy pause. Writer-free legacy and login paths are explicitly distinct from that pool contract and keep their existing observation behavior.

## Bounded pool quota observations

`src/codex/quota-history.ts` retains at most 200 raw observations per stored pool account for 30 days, bounded globally to 64 identities, 4096 observations and 2 MiB. `src/codex/quota.ts` persists these alongside the latest quota cache; the file reader caps allocation at 4 MiB and rejects nonregular/oversized input. Invalid history envelopes are discarded without blocking inference. Atomic cache replacement is best-effort single-writer persistence, not cross-process merging.

WHAM and response-header producers pass the exact captured pool writer, including refreshed replay and compact outcomes. Admission rechecks credential generation and publication UUID. Same-account refresh preserves prior history; replacement/removal invalidates it. Raw invalid percentages discard the entire trusted observation before display clamping; carried windows, reset credits alone, native main and staged-login probes never become durable pool history.

`GET /api/codex-auth/quota/history` and `ocx account history openai <pool-account-id>` read only cached, identity-checked observations. The optional limit is 1–200. Public results omit the internal publication UUID, credential generation and short-window absence proof. That proof is stored only when a complete WHAM read shows no short window, because a window missing from a sample may only be unmeasured. The pool-window diagnostic uses it to drop earlier short readings. These observations are inputs for capacity estimation; percentages alone do not establish absolute token capacity. `src/codex/quota-window-conflict.ts` (#8574) reads the same cached history for the current credential generation and reports `weeklyQuotaConflicts` on the pool account row when an earlier-reset weekly window is observed again after a later one (reset times within one hour are one window) while the earlier reset is still ahead; a true rollover or an early reset never repeats the old window. It picks no winner and never feeds admission, routing or credit consent; the dashboard card and the CLI QUOTA column only name it. The reader peeks the history (no prune, no clear, so a passive `/api/quota-pool` read changes nothing) and takes each row's credential record from the listing's one store snapshot. `ocx account history openai --pool-windows [--json]` and `GET /api/codex-auth/quota/pool-windows` expose the CLI-only read-only pool-window diagnostic (#7206). `src/codex/pool-window-diagnostic.ts` is a pure projection over one captured store snapshot; `src/codex/auth-api/pool-window-diagnostic-route.ts` captures rows through the observe-only store snapshot without decision-roster publication or store maintenance, checks generation-scoped reauthentication evidence against that captured record, rechecks account membership, credential generation and publication identity before publishing, and returns 409 if they changed. Comparable rows require a selectable, unpaused, plan-eligible, authenticated current-generation account with fresh (at most 30 minutes old) account-family short-window evidence of exactly 18,000 seconds, a future stable reset (a reset moving with observation time is excluded as sliding) and known weekly headroom. Stale, missing, weekly-blocked, weekly-unverified, unsupported/unknown and excluded rows are reported with separate coverage counts. Observed phases show `resetAtMs - five hours` as the implied window start and cyclic phase gaps; the separately labelled hypothetical section reports the 300/N minute adjacent-gap target for at least two comparable accounts, marks activation semantics unverified and proposes no activation time. Zero usage and elapsed resets never classify a window as unstarted, and a zero-usage sample needs a corroborating stable reset from an observation more than two minutes earlier before entering the comparable cohort. The diagnostic reads cached history only: it adds no persistence, timer, refresh, warmup, routing input or upstream request, and the existing single-account history response is unchanged.

## Observed effective token capacity

`src/codex/quota-capacity.ts` joins raw account-family observations with reported single-send usage attempts wholly contained within matching, unexpired reset intervals. Source, window duration and monthly-primary provenance must match; percentage delta must be at least one point. Duplicate request/attempt identities never multiply usage. Local, estimated, multi-send, independent-model and absent-attempt evidence does not supply a capacity sample.

The history read API reports a median effective token estimate and interval sample count with low confidence and explicit coverage/rounding/label-continuity assumptions. It is not a provider token limit or mathematical lower bound and never affects account selection. Truncated, unavailable or excessive usage-ledger reads produce insufficient evidence while retaining history. Publication UUID and explicit unique account label are checked around the asynchronous read; identity changes discard the estimate and refresh the returned history.

## Reset-first account ordering

Codex-only `accountPoolStrategy: "preserve-long-quota"` uses `src/codex/routing/preserve-long-quota.ts`: eligible accounts with headroom rank by longest window (proven short-only, weekly, monthly, unknown), then earliest future reset of that window, then short reset only when all tied candidates report a future one, then existing usage/stable order. Missing/elapsed deadlines do not change the category; no headroom falls back to lowest usage. For proven short-only accounts, valid short usage with a future reset also enforces the effective threshold during priority-tier filtering and placement; unproven snapshots and other strategies retain unknown-usage headroom. `src/codex/quota.ts` records `shortOnlyObservedAt` only from allowed complete identity-fenced pool or owned main WHAM evidence (measured short primary, null secondary/tertiary, no additional limits); partial headers never establish/renew it, contradictory topology or long/custom observations retract it even when WHAM percentages are unreadable or no quota snapshot can be parsed, and it expires after six hours. An accepted topology-only caller read advances the main publication sequence so an older in-flight probe cannot restore that proof; an empty noncontradictory read does not. The proof is process-local, fenced by the pool publication UUID or live main writer, and is never restored from disk; same-identity token refresh preserves it. Retained old long windows stay conservative until the normal merge retires them. Placement/preview/failover share this picker; live bindings retain existing release rules and measured destination headroom, while independent model scopes use quota. API/CLI/dashboard expose it only for Codex; defaults, eligibility, priority and other strategies remain unchanged. This is a heuristic, not an absolute-capacity optimizer. `src/codex/routing/selection.ts` supports Codex-only `accountPoolStrategy: "reset-first"`. For new shared-quota assignments it chooses the earliest future short/weekly reset after existing eligibility, priority and usage-threshold filtering; ties and absent/elapsed deadlines use the existing usage order. Seconds and milliseconds are normalized with `resetAtToMs`. Threshold zero disables usage filtering while retaining reset ordering. Monthly deadlines do not order this strategy.

Live bindings obey the cache-affinity release policy: `pool.cacheAffinity` is on by default, so threshold crossing alone retains a healthy account. A bound thread that does leave may move only onto an account with genuine quota headroom and strictly lower usage. Manual preference, scoped health and shared-cursor guards remain authoritative. Set the flag false to restore threshold rebinding of bound tasks, except for a conversation carrying live uploaded-file references. Independent `spark`/`reserve` quota scopes resolve reset-first to existing quota selection because shared reset timestamps do not describe those windows. The configured value stays unchanged.

The Codex parser in `src/oauth/pool-kernel.ts` is reexported by the compatibility facade and used by `/api/pool/settings`. Codex reports `upstreamFailoverThreshold` as a number from 0 to 20, default 3. Other kinds report null. The dashboard offers reset-first only for Codex. Codex and Anthropic also support [reset-near-weighted](reset-near-weighted.md) for new assignments.

The strategy control explains how the threshold applies. `ocx account pool openai` reports both settings. Manual-switch warnings use the routing usage
score. A known long-window score excludes short usage when its valid reset has elapsed; absent or invalid resets retain it. A reset-less terminal short window is current only when its `shortObservedAt` is not in the
future and is at most `TERMINAL_SHORT_WINDOW_FRESHNESS_MS` old; general `updatedAt` changes do not
extend that observation.

## Bound-thread rebind destination

An ordinary quota-strategy re-evaluation may move a LIVE thread only to an account that has genuine
quota headroom and is also strictly cooler than the bound account. Both bars are load-bearing.
Without the headroom bar, "strictly cooler" has no floor, so a pool whose every member sits in the
80-100% band hands a long conversation from account to account on consecutive turns; Codex prompt
caches are account-isolated, so each hop restarts from a cold prefix and a 7k-token turn becomes a
150k-token one (#4546). Without the strictly-cooler bar, `hasCodexQuotaHeadroom` — which answers
true for unknown usage, correctly for an unbound pick — would trade a warm prefix for an unmeasured
account. `CODEX_UNKNOWN_USAGE_SCORE` is 101, so the second bar excludes an unobserved destination
without a special case.

`src/codex/routing/failure-window.ts` keeps a 60-second sliding ratio beside the consecutive streak. With at least 20 terminal samples, a transient-failure ratio of 25% or higher marks the account degraded. Recovery requires 30 seconds at or below 10% while at least 20 samples remain. Below 20 samples, degradation clears once no failures remain in the window, including when the window is empty. The ratio does not depend on completion order. Degraded accounts leave the unbound candidate list, so new threads move. A live thread binding is left alone, and a manual pin stays in place unless `codexPinnedTransientPolicy` is `detour-new-threads`. The default `hold` logs that the pin is degraded and keeps using it. `codexFailureWindow: false` leaves steering to the consecutive counter. Nothing here resends a turn that already started. The window is runtime state owned by the account id, so `purgeCodexAccountRuntimeState` forgets it with the rest of the alias-keyed rows: an account deleted and recreated under the same id, and a different physical login behind `__main__`, both start undegraded rather than inheriting the predecessor's samples or its pin-degraded warning. Terminal success and transient-failure samples carry pre-dispatch provenance: the stored Pool credential generation, or the owned main dispatch's identity generation and credential fences, including A-to-B-to-A transitions. Header materialization captures that proof; terminal and sidecar callbacks retain it rather than recapturing at arrival. Pool samples retain their generation through insertion and are revalidated from one current store snapshot per insertion or lookup, so cross-process replacement after an unlocked precheck cannot donate a sample. A retired generation's degraded state, recovery timer and pin warning reset when read; rejecting an old arrival never deletes the replacement's live window. A snapshot read or parse failure is explicitly unknown and preserves the samples, degraded flag, recovery timer, retained generation and pin warning; a genuinely absent or valid empty store still retires its old generations. An expired proof cannot refill the replacement's window or contribute a late success to its sample count. This fence applies only to window samples; existing account-health and probe-lease semantics retain their own owners.

Movement is therefore bounded by the number of accounts rather than the number of turns. The rule
narrows a preference and never a refusal: a 429/402 with no success since, a failover streak, pause,
cooldown, lost generation and an unusable account all still release the binding before this rule is
consulted, and they run in `resolveCodexAccountForThreadDetailed` ahead of it. A known score of 100
with no recorded refusal is deliberately not a release path on its own — stickiness until the
account actually refuses is intended — but it does surrender the binding as soon as a sibling with
headroom exists. Unbound assignment is untouched and still takes the coolest eligible account,
because a fresh request has no warm prefix to lose. `pool.cacheAffinity` is enabled by default,
raising the bar from the threshold to genuine exhaustion.

Two call sites need the rule — the live path in `reevaluateAffinityQuota` and the side-effect-free
`previewReusableAffinityAccount` that subagent fallback reads — and they share one helper rather
than restating it, because the suite asserts the two answer identically and a preview that
disagreed would hand fallback a different account than the request actually uses.

## Uploaded-file account retention

Uploaded files are scoped to the account that issued them, so a conversation carrying live
`file_id` references is the one case where a voluntary move is not merely expensive. It orphans the
reference, and because the reference stays in conversation history every later turn is refused with
`409 account_change_file_scope` until the user re-uploads under the serving account or restarts the
conversation. Pool rotation is automatic, so any conversation with an attachment is otherwise one
rotation away from being permanently blocked (#4778).

`conversationCarriesUploadedFiles` answers that question from the request body alone — the same
predicate the refusal guard uses, so routing and refusal can never disagree about which
conversations are in scope — and `resolveResponsesCodexAuth` carries the answer into
`CodexAccountUsabilityOptions.retainAccountForUploadedFiles`. `src/codex/routing/cache-affinity.ts`
owns the rule: `retainsBoundAccountForQuota` names every reason a healthy bound account is kept,
and `mayRebindAffinityForQuota` applies the default cache-affinity bar whenever one of them holds,
even with `pool.cacheAffinity` false. That flag trades cache locality for capacity, not
correctness for capacity.

The retention is a preference over the VOLUNTARY move only, and it is not an eligibility boundary.
Genuine exhaustion and an unusable account still release the binding, and every involuntary release
that runs earlier in `resolveCodexAccountForThreadDetailed` — quota refusal, failover streak, pause,
cooldown, lost generation, affinity expiry — is untouched. A pinned conversation therefore cannot be
wedged on an account that cannot serve it, which is why the refusal remains required: it reduces how
often that refusal fires and can never replace it.

Upstream API-key usage follows the [physical-attempt account attribution contract](../dashboard-and-usage.md#upstream-key-account-attribution), independently of subscription quota observations.
`src/codex/auth-api/login-flow.ts` distinguishes HTTP 429 from an attempted warmup as `codex_warmup_rate_limited` and preserves that code in OAuth status. Failed attempted warmup does not persist replacement credentials; quota-confirmed deferred registration and HTTP 401/403 handling remain separate. `src/codex/warmup.ts` retains a known 429 when bounded error-body draining times out and retries HTTP 400/404 responses across its ordered fallback chain (`gpt-5.5`, then `gpt-6-luna`, e.g. for workspaces that retired 5.x models). Before warmup or persistence, `src/codex/auth-api/login-collision.ts` acquires native-main admission and a shared claim for a bounded pinned-path read, refusing with a retry-login message while fenced or unreadable; `src/codex/auth-collision.ts` compares supplied or observed identity without physical reads and rejects native-main and pool duplicates sharing ChatGPT account ID, personal/workspace plan bucket, and email (or missing email), excluding the reauthenticated row. Distinct members, workspace IDs, and plan buckets remain independent. A retained ID token may name an earlier workspace only when both tokens bind the same ChatGPT user ID, subject and email, while access-token account ID agrees with the envelope. This collision-only compatibility path requires a nonblank current access-token plan, uses that workspace and plan, preserves the shared claim and lifecycle fence, and never rewrites native credentials; the shared `src/codex/native-workspace.ts` resolver also binds the native request, startup policy, reconciliation, quota evidence and profile snapshot to that workspace. Repeated owned reads preserve the same identity generation. On incomplete rollover evidence, native requests keep the historical ID-token selection and strict bindings decline the conflicting envelope. Lifecycle reconciliation and retained native reads never adopt such an inconsistent token set as an account switch: the prior identity, generation, reauth, quota and duplicate block stay until a consistent file is read. Only an explicit `chatgpt_account_id` names a workspace; an `organizations[]` membership never does. Unless both tokens name the workspace, the other token must not name a different user ID, subject or email; plan, member email and the bound user come only from a token that names it; when neither does, a decodable access token supplies them, and beside an opaque bearer the ID token remains the only evidence. Without a rollover the workspace is the explicit ID claim, then the explicit access claim, then the envelope `account_id`, and only last an organization membership. The signed-in login ignores a token set the resolver rejects. `tests/codex-integration/codex-auth-collision.test.ts` and the OAuth poller cases cover this rollover and current-main duplicate rejection. Login uses the access-token plan when WHAM fails or omits its plan; usable WHAM plans take precedence. A Team usage response that reports credits without an amount fills that amount from the workspace balance before the quota is stored. The fill uses the WHAM plan, or the access-token plan when WHAM omits it (strictly for the balance lookup without copying a fallback plan into parsed usage). A failed or unusable balance read leaves the WHAM observation and does not fail the login. Coverage: `tests/codex-integration/codex-login-team-balance.test.ts`. Display-name fallback happens only after identity checks. `tests/helpers/codex-main-collision.ts`, registered by `tests/codex-integration/codex-auth-api.test.ts`, covers these admission paths. `src/codex/collision-identity.ts` also excludes existing native-main clones from automatic, pinned and exact stored-account selection without deleting config rows or credentials. Its comparison reads an identity snapshot published by owned lifecycle observations in `src/codex/account-lifecycle.ts`; passive DTO and caller-owned routing do not open native credentials. The snapshot follows same-ID member/plan changes and is scoped to the home and main identity generation. External relogins take effect at the next owned observation; confirmed API-key-only login clears prior ChatGPT collision evidence, while malformed reads retain it (`readMainAuth` accepts omitted `auth_mode`, `"api_key"`, and Codex CLI's `"apikey"` spelling for API-key-only classification when `tokens` is nullish and `OPENAI_API_KEY` is non-blank, leaving other non-token `auth_mode` values as `invalid`). Stored alias-as-email values fall back to token identity. The account DTO reports `selectionExcludedReason: "duplicate_main"` and `selectionExcludedAction`; `tests/codex-integration/codex-stored-main-duplicate.test.ts` covers existing rows, relogin, distinct members/buckets and read fences. A manual Pool pin remains a preference, not an exact binding. A validated caller-owned main credential may serve pool exhaustion or quota cooldown; an exact binding refuses instead, and observed-main pause remains effective. Successful fallback emits a constant reason-only diagnostic without credential or account identifiers. `tests/codex-integration/codex-pool-caller-fallback-policy.test.ts` covers this distinction.

## Per-account auto-switch thresholds

`codexAccountAutoSwitchThresholds` is persisted per-account routing metadata. Each 0..100 value
overrides global `autoSwitchThreshold` for that source account; absence inherits global, and 0 disables
only usage-driven switching from that account. Runtime resolves this effective value for unbound
selection, quota/reset-first bound-task re-evaluation, fill-first, [round-robin placement](codex-round-robin-placement.md), priority-tier headroom, main-account
pin reuse, previews and subagent quota fallback. Failure recovery remains separate. The stable
`__main__` alias participates, deletion removes an added account's sidecar entry, and malformed maps
degrade as a unit rather than invalidating config. Zero never disables main-account hard-lock,
startup policy binding, quota cooldowns or model entitlement checks. Pool pin reuse and caller-owned
fallback enforce relevant cooldown when the bearer matches the already-observed main credential,
including after an awaited entitlement read. This uses memory-only identity evidence; unrelated
callers and explicit Direct retain their existing policy, and an independent model's cooldown does
not block another quota scope. Cache-affinity preservation across model detours still retires shared
state at genuine 100% exhaustion, including with a zero account override; below exhaustion the
threshold remains disabled.

Refusal detection accepts the HTTP `detail` envelope and the WebSocket refused-create projection's
`error.message` envelope. Both require HTTP 400 and the complete model-specific refusal sentence;
malformed or competing envelopes, unrelated errors and postcommit stream errors authorize no replay.
The same evidence feeds bounded retries and automatic selection, including bound-thread preview and
selection. Eligible unrefused siblings replace refused accounts while pins, upload scope and threshold-zero quota policy remain authoritative.
`codexScopedExhaustionCode` exposes its result only to the post-resolution rotation gate; a code by
itself cannot bind a refusal to every credential in a heterogeneous pool.

## Ongoing priority failback

`codexAccountPriorityFailback: true` explicitly permits bound quota-strategy tasks to return to a
strictly higher priority with known non-exhausted headroom. It defaults off and requires the bound
source account's effective threshold to be positive: source override 0 disables it, while a positive
source override enables it even with global 0. A candidate's positive effective threshold requires
usage below that value; candidate 0 removes only this preference, never unknown/exhausted, health,
entitlement or hard-lock exclusions. This separate preference can lose a warm cache; ordinary
rebinding stays strictly cooler. The shared `routing.ts` helper gives preview and resolve the same
result after generation, refusal, health, pin and model checks; independent/model lanes retain their
shared-cursor isolation. Stale quota and short-window observation timestamps do not authorize this
optional move. Every member of the selected higher-priority tier must pass those checks before
lowest-usage selection.

`src/codex/quota-observation-freshness.ts` keeps process-local observation times for quota windows
that contribute to the candidate's score. Credits and partial updates preserve carried timestamps;
hydrated bars alone cannot authorize failback until live observations cover those windows. This
evidence changes no persisted quota shape, scoring, recovery or hard-lock policy. `account-priority.ts`
owns the five-minute cadence; `auth-api/pool-mode-gate.ts` bounds request-triggered attempts,
including failures, while preserving main-owner claims and per-credential WHAM dispatch backoff.
No requests means no new polling. For this reason only, stale observation proof bypasses aggregate
quota-cache freshness after the existing attempt backoff. Main refresh keeps its owned lease and
passive intent: cache bypass does not clear an inference reauthentication mark. Other prime reasons
retain their existing cache rules except the independently scheduled [pool credit renewal](pool-credit-renewal.md). The split config schema degrades malformed optional values to
false. Priority failback leaves exact-account and Direct routes unchanged; explicitly bound Direct stored accounts remain eligible for the separate credit-renewal sweep.

## Main-account policy observations

Opted-in main-account credit renewal follows the [spendable credit contract](openai-tiers.md#spendable-codex-credits). An unpaused, non-quarantined main identity with an exhausted included window keeps discovering credits even when its evidence is missing or unavailable; fresh positive evidence waits until three minutes of age for renewal. Admission remains blocked until fresh spendable evidence arrives, with the consented credit refusal's Retry-After bounded to five minutes. The existing background sweep prepares a token before WHAM, rechecks eligibility, and uses a passive probe that neither sets nor clears needs-reauth, including after identity retries. Other probes keep their existing auth behavior. A non-passive caller joining renewal applies terminal-auth quarantine, or clears it on a successful explicit refresh, only while its credential and configuration fences remain current; shared evidence does not inherit the owner's passive intent.

`src/codex/account-use-remaining.ts` owns the persistent, default-off
`codexUseRemainingQuotaAccountIds` opt-in. Effective auto-switch thresholds resolve to zero
for listed accounts; the main hard lock is bypassed in both governing windows.
Underlying thresholds remain stored, and disabling restores their current values.
Account deletion removes its opt-in. No cooldown, pause, eligibility or credit-spending
permission is removed. Selected-main and caller-owned Direct materialization use the same policy.
`src/codex/auth-api/use-remaining-route.ts` exposes authenticated GET/PUT and rolls back
the live preference when persistence fails; GET never saves. Coverage is in
`tests/codex-integration/codex-use-remaining-quota.test.ts` and the existing main-auth suite.

The main-account admission policy defaults to 98% for both short and long windows;
`codexMainAccountHardLockThresholds` permits ordered integer thresholds from 80 through 100.
Each window blocks independently. Its own passed known reset releases it and requests a fresh usage read; a missing reset keeps a measured block until fresh evidence. Use-remaining and authorized spendable credits bypass the lock. `src/codex/main-account-hard-lock-override.ts` keeps per-window unlocks in process memory; they end at the window reset, main identity change, changed reset, restart, or at most one window length when the reset is unknown.
Only resets whose normalized milliseconds fit JavaScript Date's supported range become hard-lock deadlines. An out-of-range reset remains unknown without removing the blocking percentage. Refusal messages display malformed deadlines as unknown.

A hard-lock refusal reaches every Responses client as HTTP 429 with `error.type`/`error.code`
`usage_limit_reached` (#7046), on HTTP through `cooldownErrorResponse` and on the WebSocket
error frame, so Codex ends the turn and marks a Goal usage-limited instead of sleeping through a
transient retry. `Retry-After` and `resets_at` (epoch seconds) name the same instant, and both
are omitted when nothing is known. When unpinned Pool selection reached main, `resolveCodexAuthContext`
annotates the refusal with `nextCodexPoolRecoveryAt` (`src/codex/routing/pool-recovery.ts`): the
earliest time a stored Pool account's every routing hold ends (quota cooldown, quota avoidance, soft
avoidance, pool-refresh backoff, credits-off usage-limit reset), skipping paused, plan-excluded,
quarantined, unusable or model-denied accounts, accounts outside a gated model's resolved roster (all
of them when no roster resolved), accounts under the failure-window guard or a hold with an unknown
end, and accounts with no recorded hold. That
instant replaces main's reset when it comes first, and is held to at least 60 s. It is only a retry
hint: selection is re-run from fresh state on the retry, and neither the guard, its thresholds nor
account eligibility change. Pins, Reserve and dispatch-time refusals keep main's reset.
Covered by `tests/codex-integration/main-account-hard-lock-usage-limit.test.ts`.

The outside-usage detector keeps a separate process-local baseline keyed by observed main identity.
Only validated fresh percentages with a known normalized reset from the current observation enter it;
carried policy windows, credits-only updates, writer-free observations and retired writers cannot
create warnings. A rise of at least one point in the same reset episode warns only when no main
activity was noted since 30 minutes before the preceding reading. Main credential admission notes
activity only after the policy check admits the request; a hard-lock refusal is not opencodex's own
use, so repeated refusals cannot hide a rise while the lock holds. Identity replacement drops all warnings; reset
replacement drops that window's warning. Main/all quota cleanup forgets the baseline. Warnings
expire at reset or six hours after detection. Main-card/settings DTOs and live CLI projections expose
only window kind, previous/current percentage and observation time; the notice says possible usage
outside opencodex because a long-running request can also explain the rise.

**Advisory quota publication.** Codex account-store reads and writes, native-main cache transitions and accepted quota producers use `src/lib/decision-quota-sink.ts` under the [shared Auto speed and JEV activation rule](jev-decision.md#loaded-advisory-quota). These owner-observed generations stay separate from display caches and serving-account selection. Codex header and WHAM parsers preserve invalid resets without changing display, durable history or hard-policy parsing.

## Permanent refusal auto-pause

The opt-in `providers.openai.accountAutoPause` observer in
`src/oauth/account-auto-pause.ts` uses the sent pool credential generation or main quota
writer, not the active account at response time. It persists exclusions in
`pausedCodexAccountIds` with revision/reason/time in `codexAccountPauseState`, clears
affinities and reconciles selection. `src/codex/account-pause.ts` changes the revision
on resume. The physical guard in `src/codex/auth-context.ts` also rejects newly paused
queued sends. Confirmed permanent refusals preserve credentials instead of forcing token
refresh; threshold-triggered retries retain fixed-selector, file and send-budget guards.

Ultra Fast roster resolution uses a locally selected version raised to the Ultra Fast floor, independent of caller headers and exempt from caller-version miss limits. The per-account cache keeps both locally trusted version keys when evicting caller-selected versions. Cached Ultra Fast models are display evidence only; dispatch resolves the current credential again. When no eligible retry account remains, the original upstream response is retained.

After account selection, Auto checks the live credential against the fingerprint of a confirmed, unexpired roster at that same trusted Ultra Fast version. It never uses the display list as a grant or fetches another roster to upgrade a request. A full quota window keeps Auto at Standard even when the account may use credits. Every Auto Ultrafast send, including a Pool retry, rechecks the allowlist, quota and cached grant after the queue wait and against the final headers. Losing permission refuses the prepared send locally without moving to another target or cooling the Combo for the next request.
