# Responses Spend Reservations

How the Responses data plane reserves credential hops and durable spend before dispatch, and what a
spent budget tells the client. Dispatch and retry behavior is in
[Responses transport](responses.md) and [Responses failover](responses-failover.md).

## Workflow physical-send ceiling

`src/lib/workflow-budget.ts` atomically checks and claims one root slot at physical admission.
`request-spend.ts` connects this count to both enforced and observe-only request budgets;
reporter retries, concurrent requests and adapter-owned permits share the root's existing window.
Unused dispatch permits consume no root sends, and cleanup cannot refund a claimed physical start.
If root or physical admission refuses after token seeding, the observer immediately retires that exact unstarted seed; started seeds and other pending bookings retain their owners. Permit release remains responsible for the unused request-send booking.
Root-table eviction preserves active leases, any unexpired send or child counts, and exhausted
durable spend. Only an idle root with no remaining windowed history and no exhausted spend is
reusable; when none is safe, a new root is refused before insertion. Count history remains
process-local, and live limit changes do not reset it. tests/lib/workflow-budget.test.ts
pins partial-history retention, empty-root reuse, saturation, window expiry and limit changes.
Observe-only reports reconcile those starts once; already-sent legacy reports remain recorded.
The confirmed same-account gated-model ladder owns one non-renewable allowance of seven retries
over the shared ledger. Each rung obtains fresh normal-capacity durable spend admission and a
producer held across its fetch; root and token refusals retain the last upstream response.
Daybreak account retries commit the permit after the final credential and cancellation checks, at the HTTP send or WebSocket create frame. Transient retries after a pre-output overload also charge only when the transport starts. A local refusal releases the unused booking. Once transport starts, its send remains charged even if the response is lost.
Ordinary reservation refunds do not replenish this allowance. The exception does not increase
the ordinary parent's send or target-change allowances.
tests/responses/responses-workflow-send-ceiling.test.ts covers both spend modes and retry helpers.
Every new inbound WebSocket inference turn admits its root before dispatch and attaches the workflow
lease to its active turn. Terminal output or cancellation releases that lease; sequential frames
retain the same physical-send window. tests/responses/responses-websocket-workflow-ceiling.test.ts
starts with an unseen root and verifies its ceiling and lease cleanup in both spend modes.

Native steering and injection keep that same turn lease across saved-result continuations.
Each explicit successor `response.create` claims and reports a fresh physical start after pacing
and credential revalidation, immediately before its frame is sent. `response.steer` and
`response.inject` are control frames, not new sends. `src/server/responses/native-continuation-send.ts` uses a fresh
reporter without an initial or recovery permit; unconfigured chains do not acquire the retry
ladder's default send cap. Every native-capable executor — the initial passthrough send and each
recovery leg (rebuild, OAuth replay, wire refresh and rate-limit replay) — installs that admission
hook, so a continuation on a recovered socket is admitted the same way as on the first. Each
successor reserves a fresh token seed before claiming its root slot, priced on the exact
reconstructed successor frame, never reusing the opening input estimate. The reporter resolves
the selected candidate's spend identity at physical admission for both initial and successor
sends; tests/responses/responses-workflow-send-ceiling.test.ts covers that pairing.
An explicit successor
`max_output_tokens` replaces its output reservation (null removes it); when the wire omits that
field, the caller's existing local output reservation remains, including canonical-backend stripping.
Explicit starts have separate physical
allowance; ordinary retry and bounded recovery grants are not replenished, including when recovery
is created after earlier successors. A refused successor sends no upstream frame and ends the chain with
the original locally constructed 429 response, including its workflow-refusal provenance and header.
The request log retains that refusal's HTTP status rather than mapping the failed terminal to 502.
It never falls back to HTTP or replays the initial request.
The same known local refusal reaches the response stream when no continuation pacing hook is installed.
The tracker carries each new denial's reason and spend detail into that response without recording the refusal event twice.
tests/responses/ws-native-continuation-send-budget.test.ts covers both native modes and spend
policies, repeated sends, cancellation before dispatch, control frames, unconfigured long chains,
per-leg hook coverage and successor-estimate refusals.

Workflow refusals constructed inside native Messages keep the Anthropic `{ type: "error", error: { type, message, code } }`
envelope, HTTP status, local-refusal header and its CORS exposure. Projection preserves process-local proxy
provenance, workflow presentation scope and any non-replayable marker. This applies both when the spend observer records the denial and
when the request's physical limit refuses before the root observer can record it; the latter still names
an exhausted live root accurately. tests/responses/responses-spend-contract-c.test.ts covers both paths.
tests/claude-integration/messages-sse-workflow-refusal.test.ts pins the approved bound and unbound spend messages.

## Prepaid initial sends

`src/server/responses/core-combo.ts` derives each target scope before reserving its initial send.
That reservation occupies the shared ceiling immediately; it is not a completed inference.
`comboInitialSend` hands only that child's single-use permit to `request-send-budget.ts`.
`initialSendAllowance` includes that one prepaid send while `remainingBaseSends` keeps every
booking spent. Other pending external bookings never become this child's free headroom.
Generic Combo rebuilds use the same shared allowance even without an opt-in retry or spend
policy. Their reporter settles at physical executor admission after pacing, using the exact
prepaid recovery permit when present; unsent repairs and credential hops remain refundable.
Anthropic pool rotations, including direct requests, reserve an `auth-recovery` hop against the
shared allowance and may use its existing final-recovery reserve; account-count limits still apply.
Configured transient totals subtract an owner-local counter updated by physical receipts, adapter
observers and retry-helper reports, not shared-ledger deltas. Earlier Combo targets, later bookings
by other owners and the child's unsent booking do not consume that total; the shared ceiling and
later-target holdback still intersect it.

Initial passthrough and budgeted translated HTTP ladders report at the final executor admission,
after pacing, credential rebuild and local egress checks, rather than at retry callback entry.
The one-shot receipt survives rebuilt request init and nested executor wrappers. The WebSocket
receipt runs immediately before the frame is sent; a refused receipt sends no frame and never
permits SSE fallback.
Adapter-owned dispatch claims the prepaid permit once through the live adapter view and closes
its external booking with `assumeCharge`. A fresh derived scope binds its actual first endpoint
without consuming a recovery transition; later endpoint moves keep ordinary transition limits.
Unsent exits release once at Combo/ingress cleanup. Ordinary runTurn transfers cleanup at its first
attempt; hosted media transfers before returning its streaming Response and retains ownership until
its producer settles, including cancellation and synchronous failure before dispatch.
Native Chat includes only its owning prepaid send in its initial ladder and confirms that permit at
the final HTTP receipt; local egress refusal leaves it refundable. Initial-ladder receipts close their
own external booking with `assumeCharge`; later sends reserve their own capacity instead of settling
another owner's pending booking. Cleanup cannot refund real work. Detached judge budgets and leases stay separate.
tests/responses/responses-first-send-reservation.test.ts and
tests/responses/responses-dispatch-receipt.test.ts pin these boundaries.

`src/server/responses/sidecar-send-budget.ts` binds hosted search, image and video model sends to the shared request ledger. Generic HTTP/WS receipts settle a prepaid permit or reserve a fresh send, including for reset retries and later tool rounds. A refusal or cancellation before dispatch leaves the booking refundable.
The default guarded policy starts with three base sends and one recovery-only send. Before the first direct hosted model send, ingress sizes the base allowance from bounded model rounds, request-wide 429 retries and the transport’s per-dispatch retry bound. Search also includes its forced-answer retry, optional empty-completion retry and applicable thinking-signature recovery. Explicit and Combo caps and the separate credential recovery reserve still apply.
Adapter-owned `fetchResponse` and `runTurn` receive the live ledger and report their own sends. The current iteration adapter determines who settles the send after rotation. Hosted tool execution itself leaves the model booking untouched.
A credential hop stays pending until guarded dispatch. Generic receipts consume its permit, while adapters claim it through their budget view. Iteration cleanup releases an unsent hop once. If an asynchronous runTurn producer still owns the hop, producer settlement releases it and clears its matching pending reference.
For adapter-owned fetch sidecars, the guarded inference executor publishes the first send. The adapter reports subsequent sends. Zed account lookup and token exchange use a separate provider-policy executor. Hosted search preserves it across the pacing deadline wrapper, and hosted media selects the unpaced executor with its own support binding. Preparation borrows any live pre-acquired concurrency lease without transferring it to a support response body. Inference transfers the lease to its response body, or reacquires capacity if the lease has already been released. Attempt cleanup releases an unused lease when preparation fails or is cancelled. Only admitted completions publish an attempt and charge a send.
tests/responses/responses-sidecar-usage.test.ts covers one- and two-send caps for generic hosted search and media. The reservation, producer and WS tests in `tests/responses/` cover settlement and release without expanding explicit caps.

The optional Anthropic-hosted Advisor on translated Messages turns is withheld from the first
send whose selected target has an applicable captured root, identity or pool token ceiling or has
[ambiguous credential ownership](../advisor.md#claude-codes-typed-advisor-server-tool).
Its secondary model usage has no independent reservation and settlement contract. Before optional planning,
`src/server/responses/sidecar-execution.ts` queries the policy with the actual authenticated spend
target if a destination-eligible Advisor declaration or replay is present. Destination eligibility
uses the transport's resolved `initialAdapterProvider`, including proactive key selection and model wire overrides.
The query captures original ceilings without starting accounting, reserving a seed or choosing its mode; an already started budget
keeps its policy. `request-spend.ts` retains the original frozen ceilings even when Combo prepayment
selected observe-only accounting before its child had an identity. `hasCapturedSpendCeiling` on
`src/lib/request-execution-budget.ts` and its derived/adapter views checks that snapshot against the
actual target without changing enforcement mode, effective admission policy, physical limits or
reservations. The Responses owner exposes that query separately from its adapter budget and supplies
the actual request root, never a target-supplied root. An observer's query is authoritative even when
it returns false. Without that query, enforced spend still withholds optional work, and otherwise
`requestHasCapturedSpendCeiling` checks the holder's published `spendAdmissionPolicy`. If the holder
has no snapshot, the query lazily freezes shared numeric ceilings for the factory ledger or
legacy/foreign holder. Derived scopes and adapter views retain the same query owner and snapshot.
Querying does not install a spend observer, promote a holder or change main-model accounting.
tests/responses/responses-first-send-spend-policy.test.ts covers these holder forms, that separation and
live policy changes in both directions. Its key-rotation wire cases also cover target-dependent
authoritative queries on main, web-search and named-tool turns: replacement ceilings withhold the
hosted tool, replay and beta; an earlier withholding is never undone by an unlimited replacement.
The request-owned `hostedAdvisorSpendGuard` runs inside every selected adapter's `buildRequest`
wrapper after credential admission, including sidecar copies and dispatch-time reselection. The
builder supplies its own effective provider so a rebuilt credential route's default adapter cannot
override the selected wire's eligibility. It reuses the same captured policy. Explicit hosted
Messages selections refuse capped targets before dispatch. Optional turns can normalize a newly
unmatched named choice and rebuild the outer delivery maps once. Both paths preserve main-model
accounting. The hosted-only target binding in `src/server/responses/request-transport.ts`
uses the effective Anthropic serializer to identify the admitted key, including on local-mode
gateways, and verifies the binding on final headers [before the send receipt](../advisor.md#claude-codes-typed-advisor-server-tool).
`request-spend-target.ts` keeps that binding separate from ordinary main-model accounting.
For Anthropic OAuth it hashes the admitted serving snapshot's provider and account ID with the
existing OAuth label function. Same-ID accounts in the two instances stay separate; an ambient
selection change cannot replace the request's identity until the normal credential admission
accepts a new snapshot. Provider display tags and generic account log fields remain unchanged.
Withholding removes both declaration and Advisor replay. Other completed exchanges in the same
validated run retain their original anchor, order and destination restrictions.
Optional turns keep their other tools and the separately budgeted
[proxy Advisor](../advisor.md#claude-codes-typed-advisor-server-tool).
tests/claude-integration/claude-translated-advisor-tool.test.ts checks the wire, accounting, admitted identity and captured policy changes.

## Auxiliary search inference

Anthropic web-search helpers in Responses, RunTurn and the passthrough bridge reserve an `auxiliary`
send before each physical attempt. The shared request's base/total allowance and root count apply in
both spend modes. A helper cannot consume the final recovery reserve, change routed target history,
or settle a parent's initial/hop permit. Unsent reservations remain refundable. An inherited budget
without a physical workflow observer uses synchronous root precheck, permit admission and root claim;
a refused root returns the still-unused booking before any helper I/O. In that fallback, permit
admission does not itself charge the root; the following root claim owns the single count.
Each query invocation owns a fresh seed; bounded reset retries reuse that seed but book each send.
Admission uses the helper's text/tool estimate and wire output ceiling, its Anthropic pool, and no
identity scope inherited from the routed account. Pending parent seeds stay live. Routed terminal usage
settles only a routed send; helper usage remains conservatively unresolved until independently known.
Auxiliary root/pool refusals retain refusal counters and workflow events without marking the whole
request terminal. A caught search error can precede a successful answer; later routed refusals still
set terminal metadata, and an auxiliary refusal never clears an earlier terminal reason.
Standalone search without a request budget and non-Anthropic search backends retain their existing paths.

## Credential-hop reservations

A credential rotation inside one provider's roster reserves a hop from the request's shared send
budget before it knows whether a rotation is even possible, because the reservation is the charge:
`reserveDispatch` spends, `permit.use()` only confirms which leg sent, and `permit.release()` is
idempotent and a no-op once used. Every ladder therefore owes the budget an answer on every exit.
Anthropic sidecar rotation releases its still-unused hop when rotation throws or returns `null`,
without dispatching a replacement. A thrown error is rethrown unchanged; cancellation during the
inline throttle wait makes rotation return `null`, so the sidecar releases the hop and returns `null`.

Generic OAuth and Anthropic OAuth snapshot the eligible roster before dispatch. Their rotation ceiling
is `max(3, min(eligibleCount, 6) - 1)` (Anthropic explicit 5h/7d `rejected` windows may pass six up to
18 within the shared 18-send ceiling); live selection still removes accounts in cooldown. Only the ingress-owned
default execution budget expands when at least two accounts are eligible: its base and total ceilings
cover up to `TRANSIENT_RETRY_MAX_ATTEMPTS` sends per eligible account (currently three), for at most
`GENERIC_OAUTH_MAX_ACCOUNTS_PER_REQUEST` (six) accounts, so the default ingress ceiling is 18 sends
whatever the roster size. A single
eligible account keeps the existing base ceiling of three and total ceiling of four. Explicit caller
ceilings and combo-derived scopes keep their existing limits.

A helper recovery's prepaid hop remains part of the full leg attempt allowance. An adapter-owned
pending hop reconciles the actual target synchronously: a regional endpoint change refunds the old
reservation and re-reserves the new transition, so the transition cap is enforced without charging
or sending twice. Diagnostic key changes alone are not transitions; a real destination change is.
One exception: a rebuild that the caller itself performed mid-flight — Kiro's reset-triggered
credential rebuild retargeting the request to another region's canonical host — marks its admission
`rebasedTarget`. The physical destination is still recorded, but the move consumes neither the
single target transition nor the alternate-target allowance: it was authorized work, not a failover
decision, and the endpoint fallback keeps ownership of the one transition it may still need.
Admission, reservation and refund use the same alternate-target charging predicate. A validated
rebase remains eligible after that allowance is spent, while replay safety and the total-send cap still apply.
An externally reported rebase retains its exact pending receipt and prepaid proof. Releasing it
refunds only charges it made; reporting or assuming that receipt prevents a later refund.

The hop pays for a replay that some *other* layer dispatches, so which layer settles the
reservation follows the dispatcher, not the ladder. A helper-routed replay reports the same
physical send back through `onSendsConsumed`; that is what `countedExternally: true` names, and the
reporter's first send settles only its named pending permit instead of adding a second charge.
`transientSendReporter` captures that permit before entering a helper; a later handoff cannot
replace it. `reportDispatchSends` verifies shared-ledger ownership and consumes one receipt only.
Native Chat and Messages combo children carry the same exact permit to their physical-send boundary.
Native Messages inherits the per-target budget and opens no second tracker; enforced starts use
the shared reporter, and observe-only starts confirm the exact permit at the final HTTP receipt.
Reset-only generic combo helpers report their named prepaid receipt too, without changing
the selected retry cap; compaction reconciliation therefore does not count that source again.
Without enforced spend, numeric `used` updates and unnamed, foreign, released or already-reported permits charge
sends without consuming another reservation. Enforced spend accepts only claimed physical starts; extra retries remain full charges. Reports may arrive
out of reservation order; no FIFO ordering is required. An adapter
that owns its transport — Kiro's reset ladder, Cursor's transport ladder, or Devin's bounded
pre-output stated-reset replay — reserves once per physical send instead, so no reporter ever
arrives. Those ladders are handed
`adapterDispatchBudget`, a live delegating view of the same budget that spends a permit passed down
through `pendingHopPermit` on the adapter's first reservation. Claiming keeps that exact permit
refundable across pacing and `beforeDispatch`; `use()` or `assumeCharge()` closes its external
booking only at physical consumption. Both methods share the underlying single-use state, and
release remains idempotent. A used or released exact-owned permit cannot authorize another send.
When spend enforcement is inactive a combo-owned or compaction-prepaid send is settled by the
physical-dispatch receipt; when it is active the shared physical-send reporter keeps ownership, so
a send is never charged by both. Other callers keep early settlement only when enforcement is inactive;
enforced permits stay refundable until execution.
For a Codex WebSocket request, the receipt runs before the frame is sent and at most once across
the WS attempt and its HTTP fallback. See [cache-miss spend admission](upload-reduction.md#cache-miss-spend-admission) for incremental resends. If WS send then fails and HTTP refuses before dispatch, that
accepted booking remains charged even though no physical send occurred.
The existing `refundableAdapterDispatchBudget` view stays available to direct Antigravity search;
its legacy already-settled-hop replacement still requires a fresh admitted reservation.
tests/responses/responses-hosted-send-unsent-hop.test.ts covers real Vertex hosted-search queued
cancellation, search/image/video pre-dispatch failure, dispatched cancellation and transition admission.
Letting both layers charge is how one physical send became two charges, and how a
spent allowance answered a 429 with a synthetic error instead of the rate limit it was recovering
from (#4709).

`run-turn-execution.ts` passes the same physical-send and recovery-withheld observers used by the
request-building adapter path. Devin builds one `createAdapterPhysicalSend` for the whole
`GetChatMessage` invocation. Its helper supports at most two pre-output replays, but the adapter sets
zero wait allowance, so positive reset delays surface immediately. The outer runTurn records ordinal 1; the shared observer
adds only ordinals above 1 to `sendCount`; the execution budget still reserves every ordinal. A
replay reserves only after its server-stated wait. If admission is refused, no inference I/O occurs,
`retry-send-budget` is recorded, and the preceding provider 429 remains the returned error.

Confirmation happens at the dispatch boundary rather than at the rotation. `adapter-dispatch.ts`
passes an `onDispatch` callback that the rebuild invokes immediately before the wire, and skips it
when the adapter owns dispatch: settling there first would hand that adapter a dead permit, which
it reads as an exhausted request and stops sending on. `adapter-continuation.ts` never confirms,
because its replay is the next loop iteration. `run-turn-execution.ts` always hands the reservation
down, because a runTurn adapter is by definition the layer that sends. The passthrough ladder keeps
the shape it already had: reserve with `countedExternally: true` and pass the permit to the rebuild.

An explicit provider `transientRetryOn5xx.attempts` value caps physical sends (target-local in a
Combo). Once spent, a passthrough rebuild returns the preceding response. Unconfigured recovery
uses the guarded profile's shared reserve and existing hop-permit settlement.

What must not happen is a ladder that charges and then returns through a path that neither confirms
nor releases. That is not a lost send; it is a send the request never made, spending an allowance a
later recovery in the same request then cannot have. tests/lib/execution-budget-permits.test.ts
pins the settlement rule and every ladder shape against exactly that, and
tests/responses/responses-core-modules.test.ts pins the adapter view's live delegation.

Shared response-log retention and native SSE inspection pacing follow the [bounded inspection contract](byte-accounting.md#response-log-inspection); other subsystem behavior remains unchanged.

A combo derives a policy scope per target, and that derivation has to happen inside the budget
factory. Overriding the public `used` property shares only what callers read from outside:
`remainingBaseSends`, the total check and the reserve test all consult the factory's own private
counter, which an overridden property cannot reach. Each derived scope therefore admitted
dispatches as though the request had spent nothing, and the per-target holdback in
`comboTargetSendBudget` — expressed against `maxTotalModelSends` — had nothing to hold back from,
so a long failover combo could exhaust the allowance before its later declared targets were ever
attempted. `deriveRequestExecutionBudget` binds the scope to the parent's real ledger instead.

Three things travel on that shared ledger and have to travel together. The spend and the pending
externally-counted bookings, because a pending booking is a send already counted in the total and
waiting for its reporter, so sharing one without the other would either charge that send twice or
never charge it. And the durable-spend observer below, because it books by watching this counter
move: a derived scope that spent the counter without carrying the observer would move it without
booking, and a combo child's sends would go missing from the ledger. `permit.assumeCharge()`
closes its booking on the same shared ledger, so the adapter handoff above and the combo
derivation agree rather than each settling against a counter the other cannot see.

Recovery reserves, alternate-target allowances and transitions are target-local. The physical-send total
is shared. An explicit native v1 compact retry ceiling lives on that ledger, so remembered handoffs
including Combo retain the ceiling, pending reservations and spend observer. Without a shared ledger,
the ceiling also follows the live caller allowance and charges that caller before dispatch. Opaque spend
or workflow observers, unverifiable reservations and unshareable prepaid receipts refuse before dispatch.

## Durable spend reservations

Azure's opt-in `minMaxOutputTokens` and the minimum of 16 for translated Messages and Chat Completions on the official OpenAI API
are resolved by `src/adapters/output-budget.ts` for both serialization and spend admission. Final Responses route
normalization reserves the effective explicit output cap; Combo prepayment computes it for
each concrete target before booking. Neither path changes the caller-owned cap or carries
one target's floor to the next. tests/responses/responses-spend-anchor.test.ts checks
both Azure aliases, direct and Combo dispatch, refusal below the floor and wire-time reservation.

The request's send budget bounds how many times it may reach upstream; the spend ledger bounds
what those sends may cost, and it is the only bound here that survives a restart. Its production
caller is `request-spend.ts`, installed on the execution budget at genuine ingress in `core.ts`
and parked on the log context so `addFinalRequestLog` can settle it. Native Chat installs the same tracker before its independent physical-send ladder and charges it immediately before each dispatch, so that fast path cannot bypass root, identity or provider-pool ceilings.

The tracker settles with `logCtx.usage`, and so does the row. A combo copies its child's log
context into that one only when the child commits, while the bridge binds the adapter usage later,
at the terminal frame. `executeComboResponses` therefore passes each child `onBridgeUsageBound`
(`core-options.ts`), which `bindKeyUsageFromBridge` calls after it binds. After the child commits,
the combo sets `usageFromBridge` and `usage` on its own context; a binding that came earlier waits
for the commit, and a child that fails or never commits forwards nothing. Without that, the row
and the settlement would read the usage back off the bridged Responses wire, which carries no
`providerCredits` and derives its input count from the context checkpoint. Native Responses children publish raw usage and `usageWireParsed` through the committed terminal callback before parent settlement, including terminals arriving after the commit copy. Their client-facing preflight leaves usage collection to the original inspector, including when it converts a zero-output terminal into a retryable failure. If selection already committed a keepalive head, the outer log tap also leaves usage to that raw observer once the selected native response is known; it still records terminal and error metadata. On zero-output exhaustion, the child log supplies settlement usage and the synthesized client terminal supplies only delivery metadata to the log tap. tests/responses/responses-combo-estimated-usage-spend.test.ts covers both relay modes, early and late terminals, actual usage, the durable journal and the next HTTP admission.

On native SSE failover, the failed terminal's reported usage settles the send that produced it. After an account switch, usage belongs to the replacement send. Earlier sends without usage stay unresolved. The next target reports its usage independently.

Unconfigured requests keep the legacy counter observer. Reservations increment the send counter,
refunds decrement it, and named reports reconcile prepaid sends. Enforced Responses, native Messages
and native Chat sends claim immediately before inference I/O and retain a producer through completion.
Direct [Anthropic image-context recovery](../providers/anthropic-cache-lifecycle.md) uses a separate seed for each leg.

A request fixes its enforcement mode and physical-send limit L at first spend admission or start.
Translated turns with hosted Advisor tools or replay capture numeric ceilings at outer Responses ingress
and pass them to default trackers for policy candidates and translated Combo children. Other trackers
capture ceilings at first spend admission or start, or on an earlier hosted Advisor query. Captured
ceilings and L survive configuration changes, and a tracker that starts observe-only stays observe-only.
Budget construction and ordinary enforcement previews leave policy uncaptured. Early Advisor capture
fixes only numeric ceilings. Admission or start sets accounting mode, reservations and L, including
before generic Responses sends without retry reporters. Before accounting starts, root and pool
preflight use captured numeric ceilings. Later preflight and exact seed admission share the effective
policy and prepaid proof. Pool continuity validation and shared tracking-capacity safeguards still apply.

Provider-pool accounting uses the canonical routed provider identity, not the mutable display label
that may identify an OAuth account in request logs. Responses final-route normalization captures
that identity before credential selection labels the account, and replaces it when a fallback
selects another provider. Earlier reservations retain the pool they originally charged. Native
Messages therefore shares the same pool ceiling as Responses even when its Anthropic log label
includes an account ordinal; root and account identity scopes remain independent.
Before reserving each combo hop, `core-combo.ts` updates the parent tracker's pool to the resolved
target provider; child account labels and the logical `combo` label do not create separate pools.

### Historical pool continuity and rollback

`src/lib/spend-pool-continuity.ts` applies the current provider roster and top-level
`spendPoolAliases` mapping at read time. Each configured provider P automatically owns its
ordinary salted `pool` alias, so its canonical bucket counts only toward P's group. Explicit
mapping keys are exact salted historical aliases and values are current provider IDs. Other
historical labels, including account-ordinal labels, remain unbound until explicitly mapped.
Each positive unbound bucket overlays every candidate once; original counters and send targets
never move or double-count. Restart reconstructs the same view from the current roster and mapping.

Mappings and automatic self-bindings are read-time configuration, not journal metadata. Removing
a provider or mapping changes the next view without rewriting counters or persisting identity links.
`src/lib/spend-pool-alias-validation.ts` owns the salted hash and validates that P's own alias cannot
map to Q. Padded mapping values and destinations absent from the current roster are rejected at the
write boundary; hand-edited invalid mappings warn on load and refuse applicable pool admission with
`workflow_pool_history_unresolved`, keeping existing ceilings. Configuration writes, provider-set
changes, live reconfiguration and selected-provider admission enforce owner conflicts. Validation
reads an existing home salt without creating one.

Dormant unbound history expires only when its last activity is strictly before the configured
retention cutoff. Capacity pressure cannot expire positive unknown history early. Live reservations
and seed targets remain pinned, including zero-token targets. An ordinary v1 `drop` must persist
before admission uses a reduced total; the overlay is then rebuilt before group eviction decisions.
Mapped groups retain the existing active/exhausted protection and group-activity retention rules.

New bookings use the existing `pool` hash domain for the canonical routed provider. Writers emit
only ordinary v1 records and checkpoints, without `poolContinuity` metadata or a `pool-current`
domain. Contract C is compatibility with the shipped 2.80.0 reader's own record interpretation:
2.80.0 reads these counters, compacts them and expires them using its existing per-label rules.
Downgrade does not preserve canonical cross-alias aggregation or promise the allowance 2.80.0
would have computed for the same traffic without an upgrade. Keep the current journal and salt;
restoring an older copy omits subsequent spend. Re-upgrade applies current provider self-bindings and explicit mappings
to the original balances that survived ordinary old-version retention. There is no launch fence,
wrapper enrollment or reconciliation command. tests/lib/spend-contract-c.test.ts uses the complete
frozen 2.80.0 reader in `tests/fixtures/spend-ledger-2-80-0.ts.txt` for this contract.

Unpublished experimental journals containing `pool-current` aliases or `poolContinuity` bindings
are excluded from contract C, including later checkpoints that retain those opaque aliases. The
reader ignores the deprecated bindings but preserves original balances and send targets as
unbound history; it neither converts nor immediately deletes them. Ordinary durable retention
applies. tests/lib/spend-experimental-history.test.ts covers replay, compaction and expiry.

Compaction retains valid accounting even after a corrupt complete record. Configured admission
remains refused while corruption is recorded in the live ledger; replay of the clean compacted
journal restores enforcement, matching the shipped behavior. Complete final invalid JSON values
such as `null` are corruption. An unparseable torn final line retains the existing conservative
replay rule. Storage/corruption refusals use `workflow_spend_undurable`; unsafe-file and ownership
errors remain storage failures. tests/lib/spend-corruption-compat.test.ts checks these boundaries. A newer build can add a record that older ones skip by writing `"ignorable": true`, a positive integer `v` and a new `kind`. The flag promises that no total depends on the record. Replay skips it without counting corruption, and compaction drops it. Every other unrecognized record is still corruption. That includes any version of a kind that moves a counter (`reserve`, `dispatch`, `settle`, `lost`, `abandon`, `forget`, `drop`, `checkpoint`), flagged or not, because an unreadable one is spend this build cannot see. tests/lib/spend-ignorable-records.test.ts checks both sides.

An ordinary observe-only reservation whose first write failed keeps bounded in-memory repair
metadata until it resolves or is evicted. Before reporting dispatch or terminal usage, the ledger
queues the missing ordinary reserve prefix ahead of those records. Later pruning or any admission,
including observe-only admission, retries that queue so recovered storage retains the reservation.
This grants no seed or overflow capacity and adds no journal record type or identity metadata.

With an applicable root, identity or pool ceiling, `reserveSeed` admits each selected target/key at
normal capacity before dispatch, including rootless passthrough and generic adapter ingress. Stable
retries normally reuse the seed. A new identity needs its own. A Combo child can adopt only its exact
prepaid permit on the shared ledger and exclude that reservation from preflight once.
Opted-in ChatGPT capacity, gated-model, alternate-account, refreshed-credential and rebuilt sends
each reserve the request estimate against captured ceilings before dispatch. Configured native
compact carries this admission into quota and 404 handoffs, including routed and Combo dispatch.
An exact prepaid first send keeps its receipt. Additional adapter-owned permits prepay their own
estimate. Scope changes rebook it before dispatch. Paced retries buffer the preceding refusal
within the error-body limit to release its concurrency slot before waiting for another one.
An `explicitEstimate` continuation owns its estimate and terminal usage without touching other seeds.
Additional sends reported against a shared seed use its exact scopes without allocating scope keys.

`src/lib/request-execution-budget.ts` shares a physical-start counter across derived budgets and
freezes the finite positive limit L when the request starts. The default guarded limit is four;
the initial bounded OAuth request profile allows at most eighteen.
`createPhysicalSendReporter` owns selected-seed start receipts, reports only claimed sends and
closes its producer after reconciliation. Adapter permits claim once at their physical boundary; their executor span keeps the start
rebindable until OAuth selection reaches the wire, then reports and closes it. Zed completion
requests and token-refresh replays use `src/adapters/physical-send.ts`; authentication exchanges
remain outside the inference count. Kiro retains this span through its executor-side rebuild.
Telemetry and raw numeric budget updates cannot create extra enforced send records. Native compact
uses the same unbound-history refusal explanation and workflow header as other Responses executors.
Before each [Persistent review or continuation](../catalog-effort-clamp.md#independent-review-of-ordinary-tasks), `request-spend.ts` requires separate settlement of the prior sends. On Messages a missing reading stops the turn. The other protocols go on and keep that send's whole reservation. Never settle missing usage with zero or another send's reading. After three sends under the original 3+1 ingress policy with no caller ceiling, `src/server/inference/context.ts` can use the unused recovery slot only for the revised answer's tool-free assessment. Preserve the total, explicit limits and derived scopes. Final settlement waits for producers, marks unknown usage lost, then
persists ordinary `forget` records before releasing seeds. Each tracker waits only for its own
reporters, so overlapping traffic cannot pin a completed request. Storage-failed cleanup stays
queued on the ledger and retries on later admission, pruning, reconfiguration or reporter closure.
Already-started reports retain a stable send ID and estimate through partial writes. Reporting a
batch owns every pending start before its first append; same-seed retries reconcile those records
without admitting another send. Owner errors propagate while preserving queued liability, and
caller finalizers still close reporter leases so shutdown can drain after a failed report.
An abandoned seed leaves every admission lookup immediately. Its remaining cleanup obligation
stays separate, including when durable forgetting throws an ownership or unsafe-file error.
Send-to-seed and reference-counted scope-pin indexes avoid scanning all seeds on admission.
Forgotten send IDs do not subtract scope totals. Shutdown drains all reporters before
releasing ledger ownership; restart resolves orphan reservations conservatively without reviving
request capabilities.

Claude CLI, CodeBuddy and Qoder use one CLI invocation as one physical-count unit. The shared
`src/adapters/coding-agent/turn.ts` runner reserves a normal seed before spawning and keeps its
producer until completion. Child-internal retries and tool turns do not each consume L because
the proxy cannot observe those wire boundaries. Terminal actual usage, including usage above the
initial estimate, still settles in full. This preserves configured CLI use while bounding launches.

Within a fixed policy epoch, every live enforced request retains at least one normal-capacity
seed. For normal send capacity M and largest admitted physical limit Lmax, retained sends are
bounded by M × Lmax, with no overflow scope allocation. Legacy or experimental over-cap history
is retained and can prevent new seeds; lowering policy limits does not erase existing accounting.
tests/lib/spend-seed-overflow.test.ts covers capacity, delayed reports, persistence and finalization.
Unconfigured traffic keeps ordinary record shapes and capacity omission behavior; it does not
create seed instrumentation or identity checkpoints. tests/lib/spend-zero-config-compat.test.ts
compares exact bytes with the shipped reader for equal pool inputs.

Budget reservations retain their exact durable proof until their own dispatch/report confirms
them. A later reservation does not confirm an earlier pending send. Refunds remove the exact
send and original pool, and releasing an older permit preserves the latest surviving target.
Legacy direct charges still infer dispatch from a later charge and leave their newest booking
open. Report order updates terminal attribution; unrelated pending reservations remain independent.
tests/lib/spend-pool-continuity.test.ts covers reversed child reports and exact-pool cancellation.

Once the image-context summary dispatches, the original 413 and the pinned sends in that recovery
flow settle from their own receipts, including usage reported in HTTP failures. Each such receipt
with unknown usage remains unresolved at its reservation estimate. Ordinary requests continue to
settle aggregate terminal usage on the last routed send. A pre-output Grok/Devin 429
binds usage carried by its error event before returning the HTTP refusal, just as the ordinary
streaming and buffered bridges bind terminal usage. If deferred settlement reaches a tracker with reserved sends after its ledger lease ends, only `SPEND_LEDGER_OWNER_NOT_HELD` is dropped with the discarded ledger. Other owner and storage failures propagate with pending send IDs intact so settlement can be retried.

Replay resolves what nobody is left to settle, and resolves it as unresolved spend whatever state
it was in. Giving an undispatched one its tokens back would assume the journal is complete up to
the crash, and the torn-tail rule says it is not: a send can dispatch and die before its dispatch
record lands. It would also reset a ceiling that had already fired, and an exhausted scope
staying exhausted across a restart is the whole reason this store is on disk. Both are journaled,
so a second restart has nothing to redo.
tests/responses/responses-spend-ledger-wiring.test.ts pins the
booking, the settlement split, the refund, a ceiling that refuses a dispatch rather than
describing it afterwards, and the restart.

The request tracker checks the current policy against the exact root, identity and pool scopes
on each charge. With an applicable ceiling, any refused booking prevents a new dispatch,
including full tracking capacity or a duplicate send id; the log uses the existing specific
workflow refusal reason. Requests without an applicable ceiling remain observe-only. Enforced reports use their live seed and retain already-started liability without a new
capacity admission. Observe-only reports keep the shipped permissive behavior, including omitted
bookings at capacity.
tests/responses/responses-spend-capacity-guard.test.ts covers these boundaries.

The default policy still sets no token ceiling on any scope, so an unconfigured install accounts
and reports without refusing. An operator turns enforcement on with the `spend` section in
config.json, which `src/lib/spend-reservation-ledger.ts` resolves through
`spendPolicyFromConfig` and applies with `configureSharedSpendLedger` at startup. There is no
default figure and there deliberately never will be: this ledger is on and journaling by
default, so a shipped ceiling would start refusing real traffic on the first upgrade that ran
it, against a number nobody chose. Absent, empty and all-scopes-absent sections are the same
thing -- observe only.

The shared journal has one live writer per state directory. After the [home lease](../home-lease.md), `startServer` acquires the
`src/lib/spend-ledger-owner.ts` SQLite lease before configuration and before any listener binds;
`sharedSpendLedger` asserts that lease before construction because replay can append `lost`
records, and `configureSharedSpendLedger` asserts it before changing a live singleton. This applies
identically with and without configured ceilings: observe-only still appends, settles and compacts.
Two servers in one process and one directory share a reference-counted lease; that process cannot
hold two directories at once. Sequential ownership is allowed and concurrent ownership is not:
releasing the final reference discards the singleton, so a later directory replays its own
journal instead of inheriting figures.
Final-release hooks run before that discard while existing storage tokens remain valid; each hook
is isolated from errors in the others. Acquiring another lease or minting storage during these
hooks is refused. Releasing a non-final reference or releasing the same lease twice runs no hooks.
Acquired hooks run once per new ownership generation, after the owner is recorded and before
`acquireSpendLedgerOwner` returns; a hook error does not block acquisition, and a nested lease on an
existing owner does not run them again. The durable Codex pool affinity store uses one to open and
prune at startup ([Durable Codex Pool Affinity](../providers/codex-pool-affinity.md)).
The ledger records the ownership it was built under and
proves that exact identity on every accounting read and change, so a handle kept across a release
and a reacquire of the same directory is refused rather than resuming over writes another owner
may have made. File-backed journal and salt writers in `src/lib/spend-reservation-journal.ts` are owner-bound at construction, and a
directory entry that is a link -- including one whose target does not exist -- is refused instead
of followed. The owner database `spend-ledger-owner.sqlite` and its SQLite sidecars pass the same
`src/lib/private-sqlite-path.ts` check before the file is created and before SQLite opens it: a link, any
Windows reparse point, a directory or a hard link there fails acquisition with
`SPEND_LEDGER_OWNER_UNAVAILABLE` without creating what it names. On Windows ARM64, whose Bun build
cannot run the native attribute query, only the links and junctions `lstat` reports are refused. A separate process may use a separate directory. SQLite crash release permits the
next owner without stale-PID or TTL reclamation.

Every file check admits a ledger file only when it is a regular file, not a link, with exactly
one directory entry, owned by the process user. A refusal raises `SpendLedgerFileRefusedError`, a
`SPEND_LEDGER_OWNER_UNAVAILABLE` owner error. The error carries the file role (`journal`,
`journal-compaction`, `salt`) and the failed condition (`not-regular-file`, `symbolic-link`,
`extra-hard-link`, `foreign-owner`, `invalid-salt`), and never the path, salt, alias or request
content (#6314). Before this, one sentence covered five conditions and two files. A macOS sync
daemon briefly holding a second link to a journal inside a synced folder could then only be
diagnosed from an instrumented build. The guard is unchanged.
Responses dispatch maps this local refusal, including nested retry causes, to HTTP 503 with
`type: "server_error"` and `code: "spend_ledger_storage_unavailable"`. The sanitized role,
condition and synced-folder guidance reach the client without a "Provider unreachable" prefix.
Passthrough and compact release admission leases without recording host or account-health
failures; translated initial/recovery dispatch uses the same mapping. runTurn preserves the code
in buffered HTTP 503 responses and Combo preflight; an already committed SSE response carries
it in a structured terminal error. Generic upstream 503 remains `server_is_overloaded`.
The request log marks this as a synthetic `local-refusal`, preserves the storage code, and
releases only admission/probe leases: existing spend debt and dispatched-send charges remain.
Both 502 and 503 already belong to the internal transient-status and Combo-hop sets, so
this response correction does not change those retry sets.
`src/lib/synced-state-location.ts` is the advisory half. `acquireSpendLedgerServerLifecycle`
warns once at startup when the state directory resolves inside iCloud Drive, a File Provider
folder, Desktop/Documents with iCloud Desktop & Documents sync detected, or Desktop/Documents
while Google Drive for desktop is present (`GoogleDrive-*` under CloudStorage, or DriveFS),
and it refuses
nothing on that basis. tests/lib/spend-ledger-file-journal.test.ts pins the refusal shape, and
tests/lib/synced-state-location.test.ts pins the classification.

The journal survives an ordinary process restart once its writes reached the filesystem. It does
not claim host power-loss durability: the append path does not fsync each record, so power loss can
drop recently acknowledged filesystem writes. A torn final line remains the only replay corruption
that may be discarded quietly.

Applying a policy to a ledger that already exists reconfigures it rather than rebuilding it.
Every figure already accounted survives, so raising, lowering or clearing a ceiling changes what
is refused from here on and never what was spent. A rebuild would replay the journal into a
second set of maps while the first still held this process's open reservations, and the two
would then disagree about what is in flight.

With a ceiling configured, three places can refuse and they are ordered cheapest first. HTTP
admission refuses a root scope that is ALREADY spent, before the body is parsed, because that
question needs no token count; the pre-dispatch check in `createResponsesSendBudget` asks the
same question beside the existing send-count one; and the reservation itself refuses the send
that would CROSS a ceiling, which is the only one of the three that can see the identity and
pool scopes, since neither is known until routing picks an account. Count caps and token
ceilings are an intersection: a request passes only when every count and every ceiling admits
it, a count denial is decided before any reservation is booked, and a token denial before any
count is charged, so neither leaves the other's accounting to unwind.

## What a spent budget tells the client

A refusal this proxy made is reported as HTTP 429 with the code `request_send_budget_exhausted`,
on every dispatch path. The three paths used to disagree: passthrough answered 429 and declined
to blame the provider, the adapter paths fell through `describeUpstreamConnectFailure` and
answered 502 "Provider unreachable", and runTurn pushed an unstructured message that was inferred
back to 502 under HTTP 200.

The status is the load-bearing half. The Codex client retries 5xx and does not retry a direct
429, so reporting a local refusal as 502 makes the caller send the whole turn again — the
amplification the budget exists to stop. Encoding it as a quota code instead would stop the
client for the wrong stated reason, and the retryable streaming rate-limit codes would restart
the stream, so neither is available.

The distinct code is what an operator reads afterwards. `classifyError` keeps it by matching the
supplied type rather than the status, so an upstream 429 still classifies as
`rate_limit_exceeded` and only this proxy's own refusal carries the other code. Once a response
is committed the refusal travels as a structured terminal event — status, `errorType` and
`code` on the event itself — because an unstructured message is inferred back to 502.

A local 429 must not look like a provider one to our own routing. `rotateRunTurnAdapterOnPreflight429`
returns early on the code, before it reads the status, so a refusal cannot rotate a credential or
write a cooldown against an account that rate-limited nothing; that fake signal would outlive the
request and misroute later ones. The terminal-guard continuation loop now consults
`sendBudgetExhausted()` before it cancels the upstream body, matching the main recovery loop, so
a spent request keeps the real 429 instead of replaying on a live stream.

This is the proxy's own accounting only. Classifying an upstream 429 as org or project spend
exhaustion is a separate contract with a separate owner.
Adapter-owned retries enter the same pending dispatch metadata path as initial key sends.
The actual dispatch commits their count and recovery label once; unsent pending metadata
is discarded on process exit and is not usage evidence. See [key attribution](../dashboard-and-usage.md#upstream-key-account-attribution).
Generic refetches record metadata inside each admitted retry callback, retaining the
transient recovery reason when present and otherwise the outer recovery reason.
