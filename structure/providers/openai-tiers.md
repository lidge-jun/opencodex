# OpenAI Provider Account Modes

Management provider-validation calls use the [shared relative send-path validation](../config.md#provider-relative-send-paths) before persistence. Catalog HTTP acquisition follows the [proxy-routing contract](../catalog.md#remote-catalog-http-proxy-routing).

Explicit Codex CLI installation observation does not identify an account, attest provider selection or alter account state. See the [read-only observation contract](../runtime.md#explicit-codex-cli-installation-observation).

The configuration-only [plaintext V2 contract](../subagents.md#plaintext-v2-agent-messages)
is scoped to canonical ChatGPT Responses forwarding; other source-area behavior described here is unchanged. CLI installation inspection reason codes, including Windows deferral, follow the [runtime inspection contract](../runtime.md#lifecycle).

[Orca-linked pool accounts](../codex-home.md#orca-source-owned-account-import) use the current
source access token and leave refresh ownership with Orca. They enter the pool validation-pending;
import deduplicates by ChatGPT account ID, including shared-workspace IDs.

This current contract supersedes the provider-identity and account-selection sections of
`devlog/_fin/260717_openai_hardening`; that archived unit remains historical evidence for the
earlier three-tier implementation. The replacement contract and its verification evidence live in
`devlog/_fin/260717_openai_single_provider_option`.

## Public provider contract

In Pool mode, ordinary main/pool WHAM queries share `src/codex/quota-query-backoff.ts`: transport and non-auth
HTTP failures and unusable HTTP 200 bodies defer later queries (including forced refreshes) for
5, 10, 20, 40, then 60 minutes. Same-key callers join one read through body validation and
receive its settled result; only a confirmed reset-credit consume selects the separate post-reset
proof epoch. Its failure deadline is also recorded for ordinary main reads under the same credential,
so the epoch never bypasses pacing. Holding a native-main shared claim by itself does not bypass it.
Outside Pool mode, main usage reads retain their independent forced-refresh behavior.
A valid Retry-After can extend the delay under the existing bounded cooldown parser. Usable published
usage, including a post-reset epoch result, clears failure pacing for the same credential only;
401/403 retain the existing authentication recovery policy. Keys are scoped to
configuration home, config generation and credential generation; no credentials are retained.
Deferred calls publish neither fresh quota nor dispatch proof and do not advance quota timestamps.
The bounded process-local failure cache resets on restart; active reads are never evicted to admit
another key. Reserve and login probes are separate.
Removing a pool account prunes its query pacing before provider eligibility is checked; a late
completion from the removed account cannot restore that state.
The reset-derived cooldown recovery worker keeps its own five-minute claim interval and sweep clock;
it can retry past ordinary failure pacing, but still honors an explicit WHAM `Retry-After` deadline.

| Provider id | Product route | Credential owner | Account selection |
| --- | --- | --- | --- |
| `openai` | Codex login | current caller/main login plus the hardened Codex account store | `codexAccountMode` is `"pool"` or `"direct"`; missing mode defaults to Pool |
| `openai-apikey` | OpenAI API | configured API key or active key-pool entry | no Codex-account lookup or fallback |

`openai` is one provider identity with one bare native model group. Pool is the default for fresh
and mode-less configs. It runs the main-plus-added affinity, quota, cooldown, health, and failover
engine. Direct short-circuits that engine before pool state is read or mutated and uses only the
current caller/main-login bearer. Neither mode may fall through to `openai-apikey`, and the API
provider may not fall through to Codex-login credentials.

Caller credentials stay scoped to the selected physical route. Typed proxy admission survives
Combo/policy recursion, but raw Authorization and ChatGPT account headers are removed from
rebuilt requests at those selections or actual shadow/thread-spawn rewrites. An original caller's
Direct credential — a clean non-proxy bearer carrying a locally decoded ChatGPT account claim
(routing evidence, not signature verification), with any explicit account header matching that
claim — is captured separately and may be
restored only for the final canonical OpenAI route, under the existing Direct/Pool, native-main
claim, and entitlement rules. This restore is deliberately stricter than unchanged-route Direct
forwarding, which keeps its legacy rules. The stricter explicit-pair snapshot (JWT with matching account
header) additionally feeds optional OpenAI sidecars and is also
withheld from an unchanged keyless Cursor route; an independently supplied Cursor bearer
remains supported. A noncanonical caller-auth transport keeps only a clean single bearer with
no ChatGPT account claim: a bearer carrying a ChatGPT account claim, a combined or malformed
Authorization value, and the chatgpt-account-id header are withheld from it. Key-auth and noncanonical routes use
their own configured key or provider-owned OAuth credential. Canonical unqualified `openai`
forwarding preserves the sanitized caller/main-login bearer in Direct mode and may select a
stored native credential in Pool mode. An explicit account-qualified sidecar may select its
stored account even when the provider default is Direct. A thread-spawn marker without a rewrite
preserves the caller credential. Bearer admission can still select stored native credentials under
the existing turn claim. Claude replay may reconstruct its claimed main snapshot only for a final canonical
ChatGPT target. Alternate-account retry retains the sanitized caller input separately from the
selected Pool headers, so neither a discarded source bearer nor a Pool token becomes caller-main
authority during retry.

Explicit OpenAI sidecar authentication is retained separately in request-local memory before
Combo or policy headers are rewritten. Only the canonical sidecar resolver can restore that
single bearer and matching explicit account pair; it revalidates the existing credential and
destination rules. A recorded absence is not recaptured from a later provider request, and
combined Authorization values are rejected. This snapshot never becomes primary-provider or
alternate-main retry authentication; the original caller's native snapshot is separate.
Optional Chat/Claude stored-main enrichment still requires
the native-main turn claim.

Chat's noncanonical caller-auth branch passes only an internal permission to resolve stored
sidecar auth later. Final helper planning checks vision terminal/routed-backend and search
tool-choice/compaction/runTurn exclusions before requesting a canonical Direct candidate.
Only that concrete need, without an existing explicit snapshot or exact-account selection,
can acquire a startup- and drain-fenced native-main claim and read the stored token. The pair
stays local to sidecar headers; caller, primary, and retry authority are unchanged. Unrelated
Cursor turns therefore leave native main switchable while their upstream remains active.
Pool and exact-account sidecars continue through their existing account-selection path.

The two routes also keep separate request-compatibility contracts. The canonical ChatGPT Codex
forward destination removes public `prompt_cache_options` because that backend rejects the field
before inference; `prompt_cache_key` remains supported. `openai-apikey` and noncanonical/custom
Responses destinations preserve caller-provided options because their upstream contracts may
support them.

> Decision record: [ADR-0084](../decisions/ADR-0084-public-provider-contract.md)

Pool affinity keys a Codex V2 conversation TREE as one cohort. The binding unit is the cohort the
client already declares, because upstream keys its prompt cache the same way: `prompt_cache_key`
is `responses_metadata.session_id`, or `{source}:{parent_thread_id}` for an internal session, and
one `AgentControl` whose `session_id` is the root thread's id is shared with every sub-agent
spawned from that root. Two requests carrying the same `prompt_cache_key` are therefore served by
the same account. While the key was per thread, a tree could split across accounts while every
member kept sending one cache key, so the split member asserted a warm prefix that was
deterministically cold on its account: no failure, only a full prompt replay and the token spend
(#4780).

A request carrying `session-id` maps to an opaque `app:HMAC(session, session)` under a random
process-local key, and every root, child and grandchild of that tree resolves to it. Without a
session the cohort is read from the parent's lineage record, falling back to
`app:HMAC(parent, parent)` when this scope has not seen that parent -- which is the same key that
parent derives for itself, so a chain of parent-only turns converges rather than splitting at
every depth. No caller-supplied identifier reaches Pool state. Which requests bind at all is
unchanged -- a bare `thread-id` with neither a session nor a parent has no family anchor and
stays unbound. Components are trimmed and bounded at 512 bytes, missing or
oversized values stay unbound, raw identifiers never enter Pool state, and
account-qualified selectors skip both lookup and mutation. Selection, subagent fallback preview,
and terminal outcome accounting carry the same key so route planning cannot preview one account
and authenticate another. A transient-failure streak does not delete the live binding that
actually selected the account; the request is served by another account while the binding is kept.

**Cohort keying is not a revert of #4546 wp8, and reading it as one will flip it straight back.**
wp8 fixed a different defect: a child bound under the RAW parent id, an identity unrelated to the
root's own `app:HMAC(session, thread)` binding, so siblings shared an entry the root was not on
and a grandchild keying on its own parent landed on a key nobody had ever bound. A cohort key
cannot produce that incoherence, because the root's own binding IS the cohort key -- there is one
identity for the tree rather than two competing ones, and the grandchild-orphan property is pinned
as a test rather than left as an argument. What wp8 additionally gave each thread, a binding of
its own, is what #4780 deliberately gives up.

The cost is explicit: a tree gains cache locality and loses per-thread placement independence. All
members share one binding, so a fan-out cannot spread across accounts, and when that account is
exhausted or retired the whole tree moves together. That is correct for cache affinity and it is
a behaviour change, not a refinement. It also interacts with the send-budget and placement work
#4546 introduced, since a tree is now one binding for accounting as well as for routing.

`src/codex/lineage.ts` owns that derivation and records the family relation behind it: each
thread's own conversation key, its immediate parent's thread id, and the transitive root, so a
grandchild resolves to the same root as its parent. Records are held per authenticated scope (an
HMAC of the caller's Authorization under the same process-local key), and bounded in both
dimensions -- idle TTL and an LRU cap on records per scope, and an LRU cap on scopes. The key stays process-local; restart persistence uses its own secret ([Durable Codex Pool Affinity](codex-pool-affinity.md)).

First placement is largely subsumed by cohort keying: a member of a tree any other member has
already bound resolves to that same binding, so there is nothing to place. `pickLineageServingAccount`
remains for the one case cohort keying cannot unify -- a session-less chain whose parent this scope
has not recorded -- and is gated on the parent's key actually differing from the request's own, so
it never re-asks a question the binding lookup already answered. An ineligible or dead family
account still contributes nothing, because a stale home is worse than no hint, and the hint does
not move the shared active-account cursor. The same module exposes the root lookup other layers
use for cost attribution and a lineage-backed worker/interactive answer; admission's header-only
classification is unchanged and does not yet read it.

> Decision record: [ADR-0085](../decisions/ADR-0085-public-provider-contract.md)

An explicit `Retry-After` or an unclassified quota 429 is account-wide. A reset-derived native-model
429 is advisory and remains within its confirmed quota group: shared native quota (including
GPT-5.6 Terra/Luna) is separate from exact `gpt-reserve`. Ordinary success cannot clear Reserve.
Retired Codex Spark windows are suppressed before ingestion, hydration, presence/capacity decisions
and account/provider DTO projection; generic custom windows remain supported. Spark model-derived
response quota/reset evidence cannot become shared quota or recovery evidence. Explicit Retry-After
and credential/transport failures retain their ordinary handling.

`src/codex/quota-rejection.ts` separates a limit the account owns from one it merely belongs to.
`usage_limit_exceeded` and `insufficient_quota` name a plan window and stay reset-credit eligible.
`credit_balance_exhausted`, `organization_spend_limit_exceeded`, `project_spend_limit_exceeded` and
`organization_usage_limit_exceeded` name a balance or cap held by the organization or project, so
`classifyCodexPreStreamRejection` reports `scoped-quota-exhaustion` with `alternateRetryEligible`
false and `scopedExhaustionCode` set, and never `resetCreditEligible` — a reset credit reconciles a
ChatGPT plan window and cannot pay an organization's bill. The two sets are disjoint and share one
parser, so a `code`/`type` pair that disagrees, a duplicate key at any depth, or a case or
whitespace near-miss yields no code at all. `codexScopedExhaustionCode` exposes the scoped answer
alone for the rotation gate and fails closed, so only positive evidence changes a routing decision.

`pausedCodexAccountIds` is a persisted Pool eligibility boundary. A paused added account or the
stable `__main__` alias remains visible for maintenance and quota reads, but is excluded from new
affinity, quota rotation, cooldown probes, transient failover, and manual activation. In-flight
requests keep their captured credential. An all-paused pool fails closed.
Manual pause/resume synchronizes existing entries with a confirmed matching account and workspace,
including a duplicated main login. [Account operations](openai-accounts.md#manual-account-pause-and-resume)
owns identity matching and publication; automatic quota policies retain their per-entry decisions.
The dashboard's bulk pause action refreshes all account quotas and mutates only accounts whose
plan-relevant window is freshly confirmed at exactly 100%; unknown and failed refreshes are skipped.

A quota refusal that announces a reset carries two durations, not one. The hard cooldown governs
blocking and keeps its cap, and a separate avoidance window records the period the refusal actually
announced, bounded at six hours so a reset days out cannot take an account out of rotation for that
long. Selection and affinity reuse both pass over an account while its window is live. The window
binds the stable `__main__` alias on the same terms as an added account: the main login is not in
the configured pool and enters candidacy through its own re-insertion path, which applies the same
avoidance check the pool filters apply. Avoidance stays soft. Last-resort selection still reaches
the account when nothing else can serve, a successful recovery probe drops the window with the
cooldown it belonged to, and both operator escapes remove it: clearing a cooldown and naming an
account each clear the window from the account-wide entry and from every scoped entry, because a
reset-derived refusal records only the scoped one.

Clearing a cooldown is also the management operation for a window whose cooldown has already
lapsed. Because the cooldown is the shorter of the two durations, the state an operator usually
finds is an expired cooldown and a live window, so a live window alone makes the operation
succeed and report a clear. An account with neither reports no change, which is what keeps the
route from disclosing whether an account exists.

A confirmed manual reset-credit consumption may immediately reconcile that account's
eligible pre-existing ordinary reset-derived cooldown after a complete, non-exhausted usage
observation started after the reset. Paused or reauthentication-required accounts and
cooldowns held by another in-flight probe remain excluded; their cooldowns are retained.
Confirmation requires a readable answer. Every reset-credit read, including the consume
response on both the manual and background paths, goes through the shared bounded-body
reader, so an upstream answer past that bound is unconfirmed rather than buffered whole.
An unconfirmed manual consume leaves its operation ambiguous and reconciles nothing.
Recovery owns the specific cooldown and authenticates
main and added Pool accounts through their respective credential contracts. Main usage
publication keeps the latest successfully published observation authoritative. Pool recovery
across a credential refresh requires the actual self/joined refresh lineage, not matching
replacement timestamps. It preserves
newer failures, independent Reserve scope, explicit Retry-After, pause, pin and
selection state. Replay and `already_redeemed` are not new-reset evidence. Failed usage
recovery leaves the cooldown in place and preserves the confirmed consume success;
retrying usage must not require another credit. Reset-credit selection: a manual consume targets one credit (`/consume-selected`, sent as `credit_id`) or upstream's choice (`/consume`, no `credit_id`). Automatic redemption forwards a validated `credit_id` from the pre-dispatch read when usable and journals reservations per credit id; without a usable id, or when replaying a legacy unnamed journal entry, it omits `credit_id` and still stands down if an older credit could be consumed first, and an id-less read stands down rather than minting a new unnamed request while a named reservation for the same timestamps exists. The dashboard uses `/consume-confirmed` for either choice, with an account receipt from its inventory read. The server checks the physical account before submitting the request. `src/codex/reset-credit-operation-ledger.ts` binds an explicit `operationId` to its first target by storing a SHA-256 digest of the credit id per canonical operation in `reset_credit_manual_operation_targets` (never the id; no row means upstream chooses, so earlier ledgers keep their meaning). A known id with a different target returns 409 `target_mismatch` before replay or resume, so no recorded outcome answers for another target and the durable id is never resent with one; a new id joins an unresolved operation only for the same target, otherwise 409 `target_conflict` records nothing while the unresolved operation still blocks a fresh spend. Generic requests without `operationId` keep the legacy random `redeem_request_id` and no ledger row; selected requests require an `operationId` (`tests/codex-integration/codex-reset-credit-selection.test.ts`). While any selected operation is pending or ambiguous, the ledger transaction maintains an exact schema index on the primary operation table. Older ledger readers reject the additional schema object and cannot resume the operation without its target. The reservation and index commit together; settlement removes the index in the same transaction only after the last selected operation resolves. Generic operations do not require the index.

`codexQuotaAutoRefresh` defaults off. A minute sweep activates opted-in accounts at the retained reset.
Added pool accounts can start early after two recent passive WHAM readings on one credential show 0% and a full moving interval.
Each window is rechecked after token preparation. Both live and stored paid-credit policy apply to the shared request.
An early-only start reserves its interval and makes one attempt. A due sibling keeps its regular model fallback.
Only success records completion. A definite local route refusal or known upstream rejection restores the schedule
for the same history, even after token refresh. Unknown delivery stays reserved across restart and refresh until reset.
An explicit login starts a new history. Even for the same account, a late result from the previous login
cannot release its slot's outstanding hold. The slot can wait until the reserved boundary.
If an optional early claim fails, an independently due sibling still needs fresh persisted authorization.
Two matching observations, including a response header, retire a stale deadline regardless of the active window's age.
The worker publishes completion headers under the captured credential and identity.
Known deadlines suppress activation-owned WHAM queries, including after a restart. Discovery of missing windows
uses the normal five-minute freshness guard and backs off to an hour (5, 10, 20, 40, 60 minutes).
Passive headers can supply missing windows. Successful warmups seed future deadlines from headers.
Without headers, discovery fills the gap. Due retries are process-local.
Dashboard queries and reset-notification polling are separate owners and retain their behavior.
Inference 401s quarantine the rejected credential; failures log an opaque label and safe reason.
Paused and reauthentication-required accounts are skipped. Simultaneous five-hour and weekly starts
share one warmup. Transient failures of scheduled activations
back off from five minutes to an hour, and account deletion removes settings and retry/completion state.
Retry records name the credential generation they were observed under (main quota generation, pool
record generation). A record from a replaced or reauthenticated credential is dropped when read, and a
failure that raced a replacement is not recorded. A local `NativeMainBusyError` admission refusal sends
nothing upstream, so it retries after one minute and keeps the upstream backoff unchanged.
Main-account hard-lock also gates these billable warmups. A policy/identity skip changes neither
completion markers nor retry delay; quota reads remain available. Main refresh completes before
shared credential ownership, then prepared credentials and restrictions are rechecked. Lifecycle
cleanup uses the dependency-free quota-auto-refresh state leaf, avoiding a reconciliation cycle.

The account-pool dashboard exposes one bulk control under Advanced settings, not per-card
rows. It applies both reported 5-hour and weekly windows to every current main/added account;
new accounts do not inherit opt-in. The existing granular settings API remains authoritative.
UI writes are serialized, followed by a settings read; partial failures preserve the intended
ON/OFF action for explicit retry. OFF also clears unavailable windows with stale enabled flags.

Exact `gpt-reserve` has a separate process-local quota scope. Only global/default and shared
ordinary scopes can receive a generic quota-recovery claim; ordinary success cannot clear Reserve.
The effective Reserve capability (`isEffectiveCodexReserve`) adds only configured main-selector Reserve catalog rows,
never global/native/API-key or added-account discovery. Prefer observed Reserve metadata; a
Luna-derived fallback is explicitly marked and never becomes an observed native source on resync.
Loopback injection and catalog eligibility share the pure `loopback-target` predicates.
Runtime eligibility is separate: only trusted receiving-listener admission with source loopback,
the `codexReserveEnabled` capability and non-client role activates compatibility. A secondary listener's existence does
not affect public ingress. Admission flows through Responses, compact, WS handshake/turns,
translated replay and helper planning; missing admission is not inferred from a URL or Host header.
Claude's replay keeps its existing sidecar/routing overrides but passes the original live policy
reference separately. Policy flags/role/pause remain current through materialization and dispatch;
the replay snapshot must not hide a policy change while a send waits for pacing.

Reserve availability belongs to `reserve-availability`, not the catalog. An already-owned main
token/writer makes a capability-aware fixed WHAM GET, bounded to8s/64KiB. Ordinary disallowed,
Luna Reserve banner and exactly one allowed Reserve bucket are all required. Optional account/user
echoes must match. The max60s grant and single-flight are bound privately to the exact credential,
identity generation and a WeakMap-backed proof; refresh, revocation or identity replacement cannot
reuse a spread/copied proof. Passive usage only revokes. Ordinary quota publication uses an injected
callback to the existing validated parser/store; no runtime import of the quota/config facade is
introduced into this leaf. Before that callback, a Team body reporting credits without an amount is filled from the workspace balance with the same owned token, using the body plan or the token plan strictly for the balance lookup without mutating parsed WHAM usage. That lookup has its own budget of at most two seconds, always inside the time left on the eight-second deadline, and its timeout does not abort the deadline. A failed or timed-out fill leaves the WHAM body intact, which is still published and can still authorize Reserve while ownership and the overall deadline hold. Aborting the read itself still publishes nothing, and the fill does not read the login file. Quota types live in `quota-types` to avoid a cache/facade type cycle.
Final materializers require proof based on the exact model plus transport-scoped live config,
including custom-named canonical-forward routes that synthesize a main context. The injected
transport guard rechecks actual headers after pacing, at every HTTP attempt and WebSocket create;
expiry/revocation fails closed without renewal inside a send. Nested retry evidence preserves local
policy errors instead of recording a network failure. A missing proof does not fall through to
ordinary Luna or another account. Native vision/search helpers and standalone search refuse Reserve
under this compatibility opt-in; ordinary helper/default behavior is unchanged.
Upstream remains the entitlement authority.

`isCodexReserveOptInMissing` in `src/codex/loopback-target.ts` is the strict complement of
`isCodexReserveRequestEligible` for the opt-in reason alone: exact `gpt-reserve`, a non-client role,
loopback admission, and the Reserve capability off. Callers classify the destination as canonical forward first.
A request matching it is refused locally with HTTP 400 `invalid_request_error` naming
`codexReserveEnabled` and `ocx system settings --reserve on`, carrying no account
identifier, credential or request body, and no retry semantics. It is not a cooldown and does not use
`CodexReserveUnavailableError`, whose `CodexAccountCooldownError` base maps to 429
`rate_limit_error` through `cooldownErrorResponse` and would restate the upstream verdict this
refusal exists to replace. The other two ineligibility reasons, a client role and a non-loopback
admission source, still forward unchanged, as does a `gpt-reserve` selector an operator has aliased
or routed onto a noncanonical provider. Enabling the capability restores eligibility rather than the
refusal, so the two predicates can never both hold.

### Spendable Codex credits

WHAM `credits` is spendable usage capacity, separate from manually redeemed
`rate_limit_reset_credits`. The quota store keeps normalized flags, a finite nonnegative balance,
and a separate observation clock. When a Business or Enterprise workspace is reported as `business` without `rate_limit`, a usable credit summary without a usable balance can take its balance from finite, nonnegative `spend_control.individual_limit.remaining` with source `group_based_spend_controls`. A stored Team account or the main Team login that reports `has_credits: true` without a balance can fill the missing value from `GET /backend-api/accounts/{account_id}/remaining_balance`. The fallback uses the same credential, account egress and deadline as its WHAM probe. It preserves WHAM's spend-control and overage decisions. The main-login probe, the caller-owned main refusal read, and both stored-account and refresh-replay probes use `src/codex/workspace-credit-balance.ts` and check publication authority and credential generation after the read. A main read whose dispatch lost the publication race does not publish the balance it fetched. `tests/codex-integration/codex-credits-probes.test.ts` covers the fallback. A failed or unusable balance read leaves the original WHAM observation intact and does not affect credential health. Explicit zero/null replaces earlier evidence. Partial usage
headers retain its original clock. A positive balance with `has_credits`, or unlimited credits,
can keep an account selectable at 100% included usage for five minutes only when its id is in
`creditCodexAccountIds`. Balance evidence never grants permission: unlisted accounts retain the
default 100% hold, and opted-in accounts require fresh evidence. Included-plan `rate_limit.allowed`
does not grant or veto credit spending; a present non-null `spend_control` must be an object with
`reached: false`, and a reached or malformed control or an overage limit defeats that credit evidence.
Absent/null controls impose no veto. A refusing control retracts cached credits even without a
credits field or usage windows. Existing cached refusal flags are retained
until a fresh WHAM credits observation replaces them. Selection caps its usage score
at 99 so accounts with more included headroom remain preferred; observed percentage bars stay
unchanged. Bulk pause and complete-snapshot recovery use the same credit decision. Credits-only
payloads cannot clear cooldowns, actual request refusals still drive cooldown/failover, and the
default-on main-account hard lock retains its separate local admission policy. Registration
warmup remains conservative and does not spend paid credits to validate an exhausted account.

Stored-account refusals in `src/codex/auth-context.ts` preserve the included-window `resetAt`. For opted-in accounts with stale, missing or incomplete credits, `src/codex/pool-credit-policy.ts` supplies a retry hint at the earlier of that reset and the 300-second base cadence from `src/codex/quota-query-backoff.ts`; the latest live account-wide or selected-scope cooldown takes precedence, without importing unrelated model-group holds. Numeric and HTTP-date Retry-After input retains the existing 24-hour parser ceiling.
HTTP remains 429 and admission stays closed. Formatting never triggers a query, clears cooldown or switches accounts; query pacing remains independent. Opt-out, legacy null, known spending/overage vetoes and finite nonpositive balances without unlimited entitlement retain reset-bound advice as evidence ages. Parser-proven unavailable null carries `creditObservationUnavailable: true` through merges and persistence; replacement clears that provenance. It changes retry advice only and never authorizes spending. The same live-policy classification applies after token preparation, at materialization/dispatch and through `src/providers/openai-sidecar-credit.ts`. Main policy and ordinary upstream 429 formatting are unchanged. Coverage: `tests/codex-integration/codex-credit-retry-after.test.ts` and `tests/codex-integration/codex-credit-scoped-retry.test.ts`.
For an opted-in, unpaused main account with a currently full usage window, the existing
`src/codex/auth-api/pool-mode-gate.ts` recovery sweep renews credit observations from three minutes
of age, leaving time for token preparation before the five-minute freshness limit. Missing, zero,
restricted or retracted evidence remains eligible for recovery discovery bound to the same physical
account; a negative observation never stops later probes. Admission still requires fresh positive
or unlimited evidence and the original spending controls; flags or approximate message counts alone
cannot authorize spending. Native profile ownership, generation fences, single-flight,
query pacing and failure backoff remain in force, including upstream Retry-After. Eligibility is
checked again after token preparation. The independent hard lock still applies.
When consent is on but spendable evidence is unavailable, the local credit refusal caps Retry-After
at the base five-minute metadata recovery interval (or a sooner included reset), even when probe
backoff grows longer. Without consent, Retry-After retains the included-quota reset deadline.

Credit renewal supplies the passive option to `src/codex/auth-api/main-account-probe.ts`, including
identity retries: WHAM success and terminal 401/403 responses never set or clear needs-reauth in
this mode. Native token preparation also preserves the traffic quarantine. Other callers retain
the existing auth behavior. Failed or incomplete observations never renew the credit clock;
refreshing usage does not redeem reset credits or validate pending accounts through inference.
For keyring-only main, the exact owned token is handed from exclusive preparation to the shared WHAM read with home, identity, credential-generation and bearer checks; no second RPC runs under the shared claim. Stale or copied handoffs and late responses cannot replace quota or revoke a newer login's quarantine.
Coverage: `tests/codex-integration/main-account-credit-renewal.test.ts`. Stored accounts, including explicit namespace targets in Direct mode, use the separate [pool credit renewal](pool-credit-renewal.md) contract; their fresh spendable-evidence requirement is identical.

Credit parsing, expiry, partial updates and reset-ticket separation are covered in
`tests/codex-integration/codex-quota-parser-parity.test.ts`; selection and bulk-pause behavior
are covered in `tests/codex-integration/codex-credits-after-limit.test.ts` and
`tests/codex-integration/codex-credits-after-limit-main.test.ts`, alongside the general routing,
bulk-pause and recovery suites `tests/codex-integration/codex-routing.test.ts`,
`tests/codex-integration/codex-auth-api.test.ts` and `tests/codex-integration/codex-cooldown-recovery.test.ts`.

### Quota cache and short-window history

`src/codex/quota.ts` drops an omitted account-level short tuple from the display/rotation
cache when its stored reset instant has elapsed. Seconds and milliseconds are accepted;
future or missing deadlines remain carried, and explicit incoming short readings remain stored.
This stops partial weekly/Spark or credits-only refreshes from renewing obsolete Spark-derived
5h rows through the cache-wide `updatedAt` timestamp. Plan labels do not suppress real windows. An omitted weekly tuple is retired from the same cache when its stored `weeklyResetAt` has elapsed or the reset-ticket count dropped (a redeemed ticket zeroed the window); a missing or invalid stored deadline never expires it by the clock, and a ticket grant or unchanged count is ignored. An observation that carries the weekly window, including a later deadline, replaces the tuple directly (`tests/codex-integration/codex-quota-weekly-rollover.test.ts`).

The separately retained main-policy snapshot preserves omitted blocking short evidence even after
its reset clock passes. Credits-only, partial weekly-only, and metadata-only updates cannot remove an
existing blocking short usage reading or release its hard lock; a fresh short reading can replace
it. A validated complete WHAM snapshot can also retire the short tuple as described below.
Expired non-blocking short evidence is dropped, so it cannot take priority over a fresh blocking weekly reading. None of the weekly expiry signals above apply to this snapshot: a blocking weekly reading there is released only by an observed lower reading or a governing monthly-primary observation, because a predicted reset is not recovery evidence.

The Codex writer explicitly asks `src/quota/reset-observer.ts` to retain an absent short window
in `src/quota/reset-seen-store.ts`, with its original observation time. Detection compares only
incoming windows, so eviction emits nothing and a later real rollover still has its baseline.
Account cleanup forgets that baseline; other provider writers keep replacement semantics.
Auto-refresh uses its separately retained reset boundary after display eviction.
Regression coverage lives in `tests/codex-integration/codex-quota-parser-parity.test.ts`,
`tests/codex-integration/main-account-hard-lock-policy.test.ts`,
`tests/usage/quota-reset-observation.test.ts`, and `tests/usage/quota-reset-seen-store.test.ts`.

Codex pool display capacity in `src/providers/codex-capacity.ts` calibrates the observed Business Premium plan
`self_serve_business_prolite` at five Standard-seat units, and Pro 100 (`prolite`), Pro 200 (`pro`), and Pro 500 (`promax`) at 10, 20, and 50 Plus-seat units respectively. This estimate does not drive routing or create a
missing five-hour window. The five-hour denominator omits only fresh contributing seats with [confirmed short-window absence](../quota-snapshots.md#codex-short-window-coverage), revalidated against the current credential and observation before aggregation. Unknown plans keep the conservative baseline and are counted in `unknownPlanAccounts`. An account given an explicit `weight` (the pooled Anthropic report, where every routable seat weighs 1) bypasses the plan table and is not counted there. The same weights (`codexCapacityWeight`) weight the Codex `pooled` windows of [`GET /api/quota-pool`](../quota-pool.md#pooled-windows).

`codexMainAccountHardLock` is a local admission policy that is **on by default** since #5694, at
short 90% and long `MAIN_ACCOUNT_HARD_LOCK_PERCENT` = 98%, overridden by ordered integer
`codexMainAccountHardLockThresholds` in 80..100. The 5h/short and weekly windows each govern on
their own: either one reaching its effective threshold blocks, and an unknown or invalid reading in one never hides a block
in the other (unknown still admits). Monthly governs only a monthly-only account. A block holds
until every blocking window reads lower or is authoritatively absent, so `resetAt` is the latest blocking reset,
omitted when any blocking window has none. In the policy snapshot a reset-only weekly observation
keeps a blocking weekly tuple, mirroring the short-window rule; monthly-primary evidence still replaces it.
It blocks newly admitted identity-matched main-account requests. Pool alternatives remain eligible;
explicit main selection and stored Direct substitution do not override it. It neither pauses the
account nor clears upstream cooldown/reauth state, and management quota refresh remains available.
Fresh valid usage below the effective threshold, including 0%, or validated WHAM absence retires a measured short block;
passing a reset timestamp alone does not. A future known reset is a scheduling hint (#7312): recovery
arms one base delay the first time an identity/credential sees the hold (including a hold that appears
during token preparation), then reads WHAM metadata on the same capped 5/10/20/40/60-minute delay
calculation as usage-query failures. The due time is pulled in to the latest known reset, including one
that moved earlier or just passed, but hold reads stay at least one base interval apart; a nonterminal
401/403 retry does not re-arm the first-hold delay. An early reset redeemed elsewhere is thus learned
without inference or reset-credit use. A paused or needs-reauth main gets no hold rechecks. Skipped ticks do not extend the delay;
the physical bearer is reconciled before checking the delay, and late results cannot charge
a replacement credential. A longer valid Retry-After from any main usage reader is checked for the
current credential before the recovery worker takes a profile lease or prepares a token; a replacement
credential has a separate key and may proceed immediately.
Nonterminal 401/403 responses do not arm the successful-but-blocked recovery delay; the next
sweep may retry, while terminal authentication failure keeps its reauth quarantine. An eligible refusal on usage measured more than 60 s ago may read usage once first; skips and pacing are in [refusal read](../codex-account-controls.md#hard-lock-refusal-read).
Only fresh lower usage or validated window absence releases the lock; no reset-credit consumption is added. Failed,
missing, non-finite or out-of-range readings do not release the block. Policy validation precedes
legacy clamping. Supplementary monthly data cannot become the fallback governing window without a
monthly-only plan or explicit primary-monthly evidence. Previously unobserved usage is unknown, not
fabricated headroom.

`isMainAccountHardLockEnabled` is the single resolver: an absent key and `true` both enable the
policy, and only an explicit `false` opts out. The settings PUT stores that `false` rather than
deleting the key, and writing `true` deletes it, so the stored shape cannot disagree with the
projection the dashboard renders. Two consequences are deliberate: an opt-out written before #5694
deleted the key and therefore now reads as on, and `src/config/schema/config-schema.ts` degrades a
malformed value to `undefined`, which is also on, so a hand-edit typo cannot silently disable the
policy.

The trade-off is admission, not accounting. The main account's Luna Reserve needs an exhausted
ordinary window to activate, so while the lock is blocking Reserve cannot engage; an operator who
wants Reserve turns the setting off rather than deleting the key. This is not a reservation of the
remaining headroom: already-admitted, parallel, unmatched-keyring, or direct upstream traffic can still reach
exhaustion. Settings and the main-account DTO report enabled state separately from the current
`off`, `unknown`, `ready`, or `blocked` status. Status semantics stay in
`tests/codex-integration/main-account-hard-lock-policy.test.ts`; the default-on resolver, the per-window
boundaries, the admission consequence, and the settings opt-out round trip are covered by the
hard-lock tests registered in `scripts/test-layout/layout.json`, including
`tests/config/settings-main-account-hard-lock.test.ts`.

A single fresh valid WHAM response with a measured long primary, or an explicitly null primary and
measured secondary that supplies parsed weekly usage, can replace an obsolete short-window tuple.
Secondary must be explicitly null or explicitly long with a valid usage reading. Tertiary follows
the same rule when present; a two-window response may omit it only with `rate_limit.allowed === true`.
Long means **at least 24 hours**, matching the parser's short/long discriminator; a one-day primary
qualifies, not only a seven-day or monthly window. The policy trusts that one reported topology;
it does not require repeated observations or independently confirm upstream window completeness.
An omitted primary/secondary, omitted tertiary without that verdict, unreadable long window, unknown duration, partial headers, or invalid usage
cannot prove that the short window disappeared. All-null credits-only and tertiary-only Go/Free responses remain insufficient. Replacement proof belongs only to that observation and is never persisted;
the resulting weekly/monthly window still blocks at its long threshold (98% by default). This prevents old short-window exhaustion
from surviving indefinitely on a now weekly/monthly account. A live main writer applies that same
retirement proof to the display/rotation cache, so account selection cannot keep refusing the
recovered main account on its old short tuple. Pool accounts get the same proof from a valid complete WHAM probe (#7961): `poolWhamPolicyObservation` marks the observation from its window topology only, so a Plus to Pro upgrade cannot keep a stored pool account on the old plan's 5-hour tuple, while partial WHAM, invalid or unparseable readings, an explicit `allowed: false` verdict and response headers keep carrying it. A pool probe retires the tuple only with a live captured pool writer for that account and credential generation, the same proof its history write needs; a missing, stale or other-account writer keeps the tuple. The login usage read marks its observation the same way, but reauthentication clears the row before writing and creation refuses existing ids, so it has nothing to retire. The same complete topology, when no window declares a monthly duration and no tertiary window is present, also retires a carried monthly tuple under the same writer proof (#8067), so a Free to Pro Lite change cannot keep a pool account on the old plan's exhausted monthly reading. A complete main WHAM read with a live main writer carries the same monthly proof into both the display cache and the identity-bound policy snapshot (#8596), so a stale monthly tuple with no upstream window cannot refuse every main request. A complete, allowed read with a 5-hour primary and a weekly or null secondary carries the same monthly proof for main and pool accounts, since Plus reports that shape; an explicit `allowed: false`, invalid or unparseable readings (additional windows included), partial topology and response headers keep it. Main-only monthly filtering is not applied to pool observations, and a main observation without a live main writer still carries its tuple. Coverage lives in `tests/codex-integration/codex-credits-probes.test.ts` (pool),
`tests/codex-integration/main-quota-evidence-validation.test.ts`,
`tests/codex-integration/main-account-hard-lock-retirement.test.ts`,
`tests/codex-integration/main-quota-provenance.test.ts`, and
`tests/codex-integration/main-account-hard-lock-recovery.test.ts`; request admission without credit
consent is covered by `tests/codex-integration/main-account-credit-renewal.test.ts`.

The policy reads a separately retained identity-tagged quota snapshot, so the legacy rotation
cache's six-hour expiry does not silently release a known block. A confirmed account transition
invalidates old evidence, including an account change verified through [the owned Codex RPC](openai-accounts.md#native-main-refresh-ownership). A valid persisted policy tag for another account also retires the legacy main selection quota at the first owned observation after restart; same-account and untagged quota remain. Request-owned bearers are matched only against a credential and effective
workspace already observed under native ownership; an unrelated or unmatched keyring credential
is not attributed to stored main and introduces no physical-main read. Credential equality tags
remain process-local and never enter disk, logs, or management DTOs.
Plain-main HTTP and WebSocket Responses on the canonical OpenAI forward provider refresh cached
main usage under that same credential/workspace match, including stored-main substitution and
an identical caller-owned credential. Materialization captures a process-local dispatch proof;
HTTP delivery captures the proof of the response it publishes before any body await. Native reset selection binds a published replacement head to the replacement attempt's renewed proof
and an original head to its arrival proof, so a later context renewal cannot move ownership of those headers. Publication rechecks identity and credential
generations, including after an awaited HTTP import
and for every WebSocket frame. A replaced credential, unmatched workspace, or custom destination
cannot publish main usage. Pool health/failover handling stays scoped to Pool contexts.
The dispatch additionally fences the process-wide credential mutation epoch, so native main
refresh and same-account reauth commits reject an older response before quota observation catches
up. Publications for other credentials also conservatively drop the main update.
Each plain-main WS observer renews its live dispatch object with every captured fence unchanged.
Every invocation claims that observer's own copy before checking liveness, preventing
HTTP publication from stream-wrapper replacement Responses. A failed-upgrade HTTP fallback with no WS quota
frames remains unclaimed and publishes normally, including after an earlier attempt observed quota;
response markers remain an additional guard.
An operator-granted HTTP replacement renews only the dispatch object identity, copying all captured
credential and config fences unchanged. Its unclaimed attempt can publish only while those original
fences remain live; the failed WS observer retains its old claimed object.
`src/codex/auth-api/main-account-probe.ts` re-reads the bounded stored main credential and
rechecks its writer, bearer and generation after body/retry awaits, before publishing main usage,
credits, plan, reauth or Reserve state, including terminal 401/403 mutations. An unreadable file
or missing identity writer cannot bypass this check. A same-account bearer replacement is detected
even with no second probe; an observed A→B→A transition remains fenced by its generation. An
unchanged credential still permits an older success.
Successful same-identity responses may still return parsed ordinary info to their caller, without
shared-state updates, fresh quota or recovery proof. The account-list card uses the published cache
for such a return, so its displayed quota agrees with the hard-lock state. The snapshot retains the
unpublished marker, and Direct provider quota drops that response and any older cached report
rather than reporting stale windows. Conflicting identities
and stale errors return cached info. The request/body races and card projection are covered by
`tests/codex-integration/main-account-hard-lock-recovery.test.ts`; the ordinary return and Reserve
revocation contract remains covered by `tests/codex-integration/reserve-passive-revocation.test.ts`.

Owned startup rebuilds this binding from its pinned auth path under the native owner and exclusive
claim, after journal recovery and stage cleanup, before publishing ready. That work now runs for
every owned startup instead of only for an explicit opt-in, because the policy is on by default.
Caller-owned Direct, exact-main, fallback, and main-pin admission stays temporarily fenced during
that initialization; stored Pool alternatives remain eligible. Foreign/unknown service-home paths
neither initialize the binding nor trigger an ownership reprobe from caller-owned admission. A new
listener, and a completed manual recovery, rearms the same guarded path on an existing ready
lifecycle, including when the physical credential was replaced after the earlier listener started.
Failed initialization creates no new binding and does not withhold readiness: an absent, malformed,
or identity-conflicting pinned credential leaves the gate ready with no policy binding. A previously
verified same-process binding and its safety state remain until a valid replacement observation or
confirmed account transition; malformed or conflicting input alone is not replacement evidence.

`codexAccountPriorities` is a persisted Pool *ordering* boundary and never an eligibility one. It maps
an account id to an integer from -100 to 100, higher used earlier, with absence meaning 0. Selection
narrows the already-eligible list to the highest tier that still holds an account with quota headroom
and lets the configured strategy pick within that tier. A tier drains only when every member is over
the auto-switch threshold, cooling down, soft-avoided, paused, or needs reauth; unknown quota never
drains a tier, and every tier drained leaves the eligible list untouched. Ordering never admits an
account that pause, cooldown, health, or reauth already excluded, and never overrides those
exclusions. It adds no new rebind cause for a bound thread, which still moves only for the reasons it
already had: a quota-strategy re-evaluation when `pool.cacheAffinity` is off (threshold) or the bound
account cannot serve (the default), an account that stopped being selectable, or affinity expiry. A
conversation carrying live uploaded-file references raises that bar to the default one regardless of
`pool.cacheAffinity`; see [uploaded-file account retention](openai-accounts.md#uploaded-file-account-retention).
A transient-failure streak does not delete a live binding. A bound move requires genuine quota
headroom and strictly lower usage on the destination. The stable `__main__` alias carries an order on
equal terms with added accounts, which is what lets the Desktop login be ordered last. An absent or
empty map reproduces the prior selection sequence exactly.

Preemption moves unbound requests back up when a higher tier regains headroom, and it holds the
runtime cursor only. Under an independent quota scope it must never touch the shared active cursor,
because the scopes track separate native quota groups and a scoped request has no standing to move
the account every other scope resolves from.

A manual activation pins its account and lowers the tier ceiling to that account's own tier. The pin
is released by drain, exclusion, deletion, an explicit failover/promotion away, and any write to
`codexAccountPriorities` — a pin and an order are both the operator naming an account to use, so the
newer statement wins. Ordinary round-robin movement inside the capped tier does not release it.
`PUT /api/codex-auth/active` with a null id is the explicit release, and a release is not a
selection: it clears the pin and the stored active id, unwinds the steering a selection planted
(one-shot manual preference, runtime cursor, and the rotation seeds on the shared and independent
quota-scope rings), and leaves bound threads on their captured account and quota-avoidance health
standing — nothing was named, so nothing new applies immediately, which is why the route reports
`appliesImmediately: false` there. A release may include `expectedPinnedAccountId`: the lock-protected persisted mutation checks that exact pin again before publication, returning `account_pin_changed` if a newer pin replaced it. Callers that omit the precondition retain the explicit global release contract.
Without that last rule a pin made before any order existed, which is just an ordinary account switch,
would outrank every order set afterwards for as long as the account kept headroom.

Whether a pin is about to be released is one predicate, `codexAccountPinDrainReason` in
`src/codex/routing/pin-drain.ts`, and the surface that accepts a pin evaluates it rather than
keeping a second copy. It lives beside selection rather than in `routing.ts` for the same reason
`routing/cache-affinity.ts` does: two callers ask it and must answer identically, one acting on
the answer and one reporting it.

`PUT /api/codex-auth/active` still accepts a pin on a drained account -- a usage reading is a
preference and can be stale, so refusing would turn a proactive threshold into a hard capacity limit
-- but it reports `pinDrained` with a `pinDrainReason` of `needs_reauth`, `paused`, `unusable` or
`quota_threshold` when the next resolve would drop what it just recorded. The fields are absent when
the pin survives, so a client that does not know them reads no drain. Without this the route answered
a bare 200 and the operator watched an accepted selection be ignored one request later, which is the
contradiction reported in #4521. Reauth and pause are classified before the native-main fence,
because a selection-only caller makes every later classification answer "no drain" and a pin on a
signed-out main would otherwise read as durable.

Only an actual selection pins. Clearing the active account states that no account is chosen, so it
releases the pin instead of recording one against the `__main__` fallback that the same handler uses
for its paused check. A pin no effective active account matches is invisible — `pinned` compares the
two and reports false — while the tier filter still honours it, which would silently cap the pool at
the main account's tier.

The pin is a ceiling, not a selection: inside the capped tier the strategy cursor still moves. So the
pinned account and the effective active account are different questions, and the management API answers
both (`pinned` and `pinnedAccountId`). A surface that marks only the active account loses the pin from
view exactly when it is doing the most work — suppressing every higher tier.

A keyring-backed Codex request can carry its own forwardable ChatGPT bearer while the provider remains
in Pool mode. When the effective manual pin is `__main__`, main is not paused, and its cached quota still
has headroom, auth resolution validates the caller bearer's own gated-model roster and uses that
request-owned credential before stored-Pool selection. The credential never enters Pool persistence,
entitlement cache, or health state, nor by default affinity ([request-owned affinity](codex-request-owned-affinity.md)); this never reads the physical main credential.
If the caller lacks the requested model, a stored-account model detour may serve the request without
clearing the healthy shared main pin. With quota-strategy cache affinity, the same detour preserves an
ordinary added-account binding and shared selection beyond the proactive-switch threshold until genuine
exhaustion; pause, cooldown, reauthentication, quota refusal, and failover evidence still retire shared
state normally. A paused or quota-drained main skips the request-owned credential exception and follows
the ordinary Pool promotion path.

Without a pin, that same bearer makes main an ordinary candidate rather than a last-resort fallback.
A forwardable request-owned bearer IS main's live credential for that request — it is what would be
sent if selection named main — so `requestOwnedMainCredentialIsLive` answers the pool-liveness
question yes, and main is compared against the stored accounts on the operator's own usage, priority
and reset ordering. Selecting main then serves it from the caller's credential without claiming,
reading, reconciling or priming the stored profile, and without owning health state or (by default) affinity.
A main that wins only through that bearer is also never recorded as the shared active account: the
request resolves to main, while the persisted and runtime shared active account remain unchanged.
Answering that question with the pin predicate instead scored main `main_credential_unavailable` on
every unpinned request, so a pool with one stored sibling degraded to "stored account until it cannot
serve, then main" whatever the usage numbers, the strategy or `codexAccountPriorities` said (#5019).

Two things stay out of it. An account-gated model is still excluded, because main's roster is
discovered from the stored credential this request may not read, so candidacy alone cannot produce a
gated-model grant. Retained startup recovery and a draining profile still make main ineligible, since
those fence the identity rather than the credential. Request preview answers this from the same shared
expression: a preview that scored main differently would hand subagent fallback a different account
than the one that serves, which is the divergence #4850 closed.

> Decision record: [ADR-0086](../decisions/ADR-0086-public-provider-contract.md)
> Decision record: [ADR-9977](../decisions/ADR-9977-observed-idle-activation.md)

```text
gpt-5.6-sol                         # openai; Pool or Direct follows the provider option
main/gpt-daybreak-blue-latest       # openai; observed account-native Daybreak, Sol capability metadata
openai/gpt-daybreak-blue-latest     # Codex forward; explicit Daybreak row with Sol native metadata
openai-apikey/gpt-5.6-sol           # OpenAI API key
openai-apikey/daybreak-blue-latest  # API Daybreak alias; separate approval/provisioning
openai-apikey/gpt-5.6-sol-pro       # API Pro virtual model
``` For an OpenAI-operated Responses destination, a caller's `default` service tier is omitted unless the operator forces Fast mode; other destinations retain their own tier policy.
