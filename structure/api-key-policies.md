# API Key Policies

What a configured data-plane key (`config.apiKeys[]`, `ocx_data_…`) may reach and spend, how its
lifecycle is enforced, and how its consumption is counted. Scope lists predate this document and
are evaluated in `src/server/admission-model-scope.ts`; this document owns what budgets, expiry and
disablement add to them.

## Lifecycle

`src/server/api-key-budgets/policy.ts` derives a key's status: `disabled` when `disabled === true`,
`expired` when `expiresAt` is at or before now (an unreadable instant also reads as expired), else
`active`. `expiresAt` is an ISO 8601 instant with `Z` or an offset; `parseExpiresAtInput` refuses
a bare date or a local time with 400, as the config schema does.
`resolveDataPlaneAdmissionSecret` in `src/server/auth-cors.ts` skips every entry that is
not active before comparing secrets, so a disabled or expired key, and its pending rotation, is
refused exactly like an unknown key on every surface that admits through it. Recognising a secret
as the proxy's own ignores status: `isConfiguredDataPlaneSecret` matches every configured secret and
pending rotation, including a hand-written one without the `ocx_` prefix, so
`isProxyAdmissionSecret` still keeps an inactive key's secret off every upstream that
`validateForwardAdmissionCredential` or a native header filter guards, the management token may not
equal it, and the Claude Code environment cleanup still removes it.

Local client configurations the proxy writes take the first `apiKeys` entry without reading its
status: the Claude Code environment (`src/server/system-env.ts`, through `localAdmissionToken` in
`src/lib/local-destinations.ts`, whose ladder ends at that entry), the Claude Desktop profile
(`src/cli/claude-desktop.ts`) and OpenCode (`src/cli/opencode.ts`). On a non-loopback bind,
disabling or expiring that key therefore refuses those clients as well. The operator keeps a key
of their own first; recovery is enabling it again, moving its expiry, or moving an active key
ahead of it, after which a configuration written earlier keeps its key until it is written again.
Only the in-process self-fetch (`selfFetchAdmissionToken`) skips an inactive key.

### Connections that outlive their admission

- A Responses WebSocket (`src/server/index/websocket-handler.ts`) asks `isContextPrincipalCurrent`
  before every frame other than `response.processed`. Once the key is disabled, expired or deleted,
  or the secret the socket presented was rotated away (a pending rotation that expired included),
  a new turn gets a 401 `invalid_api_key` error frame; a turn in flight finishes. A socket opened
  with the replacement secret keeps working.
- A live or Realtime sideband socket (a native join, a Realtime standalone session, an external live
  call, dictation) admitted with a configured key asks `isAdmissionCurrent` before it relays each
  client frame, and `src/server/index/live-sideband-admission.ts` re-checks every such socket on a
  30-second sweep while one is open. Once the key is disabled, expired or deleted, or the secret the
  socket presented was rotated away, the socket stops relaying and both sides close with 4401
  `api key revoked`. A call carrying only upstream traffic can therefore run up to 30 seconds past
  the revocation. Loopback and environment-token sockets are not tracked. The admission at the
  upgrade follows the [live sideband handshake](runtime.md#live-sideband-handshake).
- A link proves itself with its key's fingerprints, and `keyFingerprints` in
  `src/server/index/optional-listeners.ts` returns none for a key that is not active. Its link
  sockets are fenced and closed with 4401 at their next frame or the sweep, as
  [Responses WebSocket over the link](remote-link.md#responses-websocket-over-the-link) describes.
- The Hub management relay (`src/server/hub-relay-auth.ts`) refuses to issue a lease to, or admit a
  read from, a disabled or expired key, so an existing lease stops at its next read. Revocation
  still accepts such a key, so a lease dropped while the key is inactive stays dropped when the key
  is enabled again ([Hub transport relay](remote-link.md#hub-transport-relay)).

## Shared provider limits

Set `providerSpendLimits` in config.json to share an estimated USD limit across local
callers and every configured proxy key. For example:

```json
{
  "providerSpendLimits": [
    { "provider": "openai", "period": "month", "limitUsd": 50 },
    { "provider": "anthropic", "period": "week", "limitUsd": 10 }
  ]
}
```

Use the routed provider ID. Periods are UTC day, Monday-based week, month or total.
Every applicable rule must allow the route, including the caller's own key policies.
The default is off. From the first enabled admission, finalized usage is grouped by
provider and UTC day in `provider-spend.sqlite` in the config directory. It does not import
older logs. Removing all rules pauses collection and preserves recorded totals.

This is a soft threshold on local cost estimates. A request can cross it, and requests
already in flight may finish. There is no billing API lookup.
Each attempt counts toward its routed provider, including a namespaced account in a combo.
Unpriced usage or an unresolved search send blocks that provider for the period.
Malformed rules on disk preserve the listener and credentials but block budget-controlled
destinations on reload until corrected. Unrelated saves preserve malformed rules even if
edited after startup. If the file disappears or becomes unreadable while the policy is
blocked, saving retains a blocking marker. A storage failure blocks configured
routes. An incomplete write marker persists across restarts and requires reconciliation.
The existing admission scope returns HTTP 403 with `key_budget_exceeded` or
`key_budget_usage_unavailable`. Traffic outside the proxy is invisible to these limits.

### Reserving headroom for parallel turns

Set `reserveUsd` on a provider rule to hold a fixed amount per active turn. For example,
`{"provider":"openai","period":"month","limitUsd":50,"reserveUsd":0.60}` allows one
more turn when $1 remains. A second simultaneous turn receives HTTP 403 with
`key_budget_exceeded` before dispatch. It may retry after the first turn finishes if
the recorded cost leaves enough room. An exact fit is allowed.

The largest configured reservation for a provider must fit all its windows. Each active
turn holds once per provider, including retries to the same provider. A streamed turn keeps
the hold until its lease ends. Cancellation releases the hold and does not guarantee that
the upstream stopped billing. Missing lifecycle ownership fails closed for opted-in routes.

This applies to native Chat, prepared Responses routes and the standalone Images relay.
Reservations live in one proxy process and disappear on restart. They do not predict the
bill, cover other endpoints or cap individual requests. Usage accounting still records the
final estimate independently. Omit `reserveUsd` to retain the original behavior.

## Budgets

A budget (`OcxApiKeyBudget` in `src/types/api-key-policy.ts`) has a metric (`usd`, `tokens` or
`requests`), a limit, a UTC calendar period (`day`, ISO `week` from Monday, `month`, or `total`)
and an optional `provider` and `model`. `model` uses the `allowedModels` grammar: a bare id or
`provider/model`. Providers compare after `baseProviderLabel`, case-insensitively (`budgetProviderKey`): the
OpenAI usage aliases fold in any case, while the account-label suffix is stripped only as written and
the key keeps its case, so `work` and `work-PABCDEF` stay two providers and a stored key normalizes to
itself. Keys compare with `sameBudgetProvider`, which ignores case.
`apiKeyBudgetSchema` in `src/config/schema/leaf-validators.ts` is strict and never `.catch`ed, like
the scope lists: a damaged budget, `disabled` or `expiresAt` drops the key rather than lifting the
limit. At most 32 budgets, with unique ids.
Provider-id migrations (`rewriteProviderReferences` in `src/providers/provider-id-rewrite.ts`, run
at startup by `src/providers/alibaba-region-startup.ts` and
`src/providers/devin-provider-merge-migration.ts`) and registry model renames
(`src/providers/model-rename-migration.ts`, run by `runModelRenameStartupMigration` in
`src/providers/model-rename-startup.ts`) re-point a budget's `provider` and `model` with the same
comparison as enforcement, so a ceiling follows its destination.
Recorded consumption is never rewritten. Once the migrated config is committed,
`carryApiKeyBudgetUsage` in `src/server/api-key-budgets/runtime.ts` records, for each budget the
migration re-pointed, an alias of that budget in `api-key-budgets.sqlite` for each provider (with
every model) or model it moved off. `runModelRenameStartupMigration` also records them when the
config cannot be persisted and the renames are adopted in memory for the run only. Those aliases
outlive the run.
Before the config is published, each of the three migrations records the same aliases as an intent
(`recordApiKeyBudgetMigrationIntent`, `api-key-budgets.migration.json`): each re-pointed budget
with the provider and model it moves to. An intent that cannot be recorded keeps the config from
being published: the Alibaba and Devin migrations stop the start, as a failed backup does, and the
model renames apply in memory for the run. Budgets another migration of the run recorded and has not
carried stay in the intent beside the new ones. A carry removes its own budgets from the intent, except one an earlier waiting re-pointing of the same budget still chains through, once
their aliases are written or saved as held, and the intent once none is left. A run that stops
between the two finds the intent at its next start and keeps the aliases of each budget the config,
read passively, names with the recorded provider and model, or with those a later migration of
the run re-pointed it to from there (`intentReaches`). A change that was refused or never saved
left those budgets as they were, so their aliases are dropped. An earlier run's intent is
judged before this run records its own.
A budget back on its old identity at the next start still counts the buckets
recorded under that identity as before, because its aliases only map identities away from it, and
the rename recording the same alias again adds nothing. A bucket counts under its recorded
provider and model, and for one budget also under every identity that budget's aliases map it
to, once however many match. A
re-pointed budget therefore counts the buckets of its old provider or model on top of whatever was
already recorded under its new one. Every other budget reports the same `used` before and after. A
budget left on the old id still counts the old buckets as recorded, one that already named the new
id does not gain the old id's history, and a whole-key or provider budget counts each bucket once.
Aliases chain within a budget, so a provider renamed and then a model renamed on it lead to the
budget both re-pointed. Without a store nothing is recorded. Aliases apply when consumption is
read, so history a pending import commits later counts the same way. A registry rename rewrites a
budget with a bare `model` and no `provider` only when every configured provider serving the
retired id renames it to the same target. A provider serves an id its saved row or a custom model
names, or that its live model discovery (`modelDiscovery.knownModels`) reports. Once no provider
serves the retired id, the target every applicable rename agrees on decides. Otherwise the budget
is left unchanged. A warning
names the key and the budget only when the providers serving the retired id disagree, so a later
start where none of them renames it is silent.
`ocx provider import-cc-switch --restore` keeps a provider a budget names.

A budget is exhausted when its consumption over the current period reaches the limit. Enforcement
is soft: requests already in flight may carry it past the limit.

### Enforcement through the scope

`admissionModelScopeOf` adds one `excluded` entry per exhausted budget to the key's
`AdmissionModelScope`, read from `src/server/api-key-budgets/runtime.ts`. `routeAllowedByScope` and
the unnamed-destination check refuse a destination any exclusion covers. Every site that enforces
the scope therefore enforces budgets too: direct routes, aliases, combo targets (a combo skips the
closed target), fallbacks, compaction overrides, captured policies of internal hops, and the
non-routed surfaces through `admissionScopeDenial`.

A destination whose model nobody named, such as a search request that sends no model or a live or Realtime join (see
[Inbound Compatibility](data-planes/inbound-compat.md)), cannot be shown to fall outside a model
budget, so `budgetCoversDestination` counts it as covered. An exhausted budget with a `model` and
no `provider` therefore closes unnamed destinations on every provider, and one that also names a
provider closes them on that provider. This fails closed in the same way a configured model list
refuses every unnamed destination.

The refusal keeps the scope contract — 403, `type: model_not_allowed_for_key`, scope presentation —
so clients and combo failover treat it as a scope refusal. `AdmissionModelDeniedError` takes the
refusing scope; when an exclusion, and not the configured lists, closed the destination, the body
adds `code: key_budget_exceeded` and the message says a budget ran out. `resets_at`, in epoch
seconds like the usage-limit envelope in `src/bridge/errors.ts`, is when the destination reopens:
the latest reset among the exhausted budgets covering it, in the key's scope and in every scope it
inherits. It is absent when one of them is a `total` budget, which never resets. A 429 is not used
because Codex and the SDKs retry it.
A budget whose consumption cannot be counted yet (`unavailable`, see [Counting](#counting)) closes
what it covers too, but its exclusion is marked `unavailable`: when no exhausted budget also covers
the destination, the refusal carries `code: key_budget_usage_unavailable`, no `resets_at`, and a
message saying usage is temporarily unavailable, so the holder retries instead of asking for a
higher limit. A combo whose targets are all closed answers with such a temporary refusal first.
Neither `key_budget_exceeded` nor `key_budget_usage_unavailable` is in the closed Chat code tables of `structure/data-planes/error-detail.md`
(they mirror `src/lib/client-error-body.ts`): the refusal is built by `admissionModelDeniedBody`
before any Chat cleanup, so its `code` and `resets_at` reach Chat Completions clients intact.
An exclusion whose `resetsAt` has passed closes nothing (`exclusionCloses`), so a scope captured at
authentication and read by a later internal hop reopens with the budget, as a fresh admission would.
It also closes a serving lane sent under its own wire id when the budget covers the lane's logical
model, the identity its usage is bucketed under: an xAI Fast request (`grok-4.7-build-fast`) is
closed by a budget on `grok-4.7` (`xaiOauthFastLogicalModel`). The configured lists keep matching the wire id.
On an xAI destination, a budget naming the lane's wire id, as a Fast-only key's picker offers it, counts
that logical model too; on any other provider the id is matched as named.
A combo whose every target the scope skips answers with the refusal of the target that reopens
first (`earliestReopeningRefusal`): a target closed by a `total` budget decides only when no other
budget-closed target reopens, and with no target closed by a budget the refusal is a plain scope refusal.
A JEV combo whose scope leaves it no member to choose answers the same way.
A refusal whose budget reset while the combo waited on a cooldown is left out of that choice.

`/v1/models` filters with `resolveAdmissionModelScope(config, admission, { budgets: false })`: a
model whose budget is exhausted stays listed. The Gemini catalog in `src/server/gemini-inbound.ts`
(model list, `GET /v1beta/models/{model}` and the local `:countTokens` estimate) and Ollama
`/api/tags` and `/api/show` in `src/server/ollama-inbound.ts` read the scope the same way, since
none of them spends anything. Only generation is refused. `/v1/usage/windows` in
`src/server/hub-usage-windows.ts` reads it that way too: cached quota windows cost nothing, and
only the configured lists decide which account a key may observe.

## Internal hops

An internal hop (an Advisor consult, the routed vision describer) is admitted with the self-fetch
credential, but its consumption belongs to the request that caused it.
`CapturedAdmissionPolicy.usageAttribution` (`src/types/admission-policy.ts`, captured in
`src/server/capture-admission-policy.ts`) carries that request's admission kind and key id, never a
secret, and a nested hop passes it on. The hop's usage row records it, so its consumption is
logged under, and counted against the budgets of, the originating key. A hop no caller admitted
is the local operator's own: Codex role sizing (`src/server/management/codex-role-auto-assign.ts`)
is captured that way, logged as loopback and charged to no key. Its paid-combo consent is the
operator's on every bind, so it reaches a metered target only through a combo whose own
`allowMeteredTargets` is true. As for an Advisor consult, a self-fetch key it presents must also have
`allowMeteredComboTargets` ([Cross-provider consultation](advisor.md#cross-provider-consultation)).

The self-fetch key's budgets never apply to another caller's hop. `captureSelfFetchCredentialPolicy`
reads that key's scope with `budgets: false`, and `resolveAdmissionModelScope` leaves out the
budgets of a key whose admission carries a caller policy. On a non-loopback bind the listener admits
the presented key itself, and the Chat listener snapshot
(`src/server/index/chat-listener-admission-policy.ts`) reads its scope without budgets when the hop
carries a registered caller policy. The caller's captured policy carries the caller's own budget
exclusions. A hop registered without a caller policy keeps the presented key's budgets, since its
usage is charged to that key.

## Counting

`api-key-budgets.sqlite` in the config directory (`src/server/api-key-budgets/store.ts`) holds one row
per key, UTC day, provider and model with requests, tokens, micro-dollars and unpriced requests,
and the aliases migrations record for the budgets they re-pointed ([Budgets](#budgets)).
`usage.jsonl` cannot serve: it may be compacted and its indexes are rebuilt from it. The file is
private (0600, Windows ACL hardening), keeps its WAL across closes like the usage filter index, and
refuses to touch a foreign database at its path or a store in a
[newer format](state-formats.md#stores-in-a-newer-format). Creation registers the file for uninstall with
the sidecar names it is about to create, and never adopts a sidecar that already existed. Every
open that classifies the file as this store and switches it to WAL also registers the file and
the `-wal` and `-shm` beside it, so a file a crash left before its first open is still removed.

`usageIncrements` turns one finalized usage row into increments: tokens from
`usageDisplayTotalTokens`, dollars from `computeEntryCost` (per attempt for a combo), one request on
the answering attempt when the status is below 400, and one unpriced request when usage exists
without a price. `recordApiKeyUsage` is called from `addRequestLog` in `src/server/request-log.ts`
through `persistUsageRow` in `src/server/request-log-usage-row.ts`, before the ledger append, for
configured admissions only, and never throws.
An OpenAI virtual model (a Pro selector from `resolveOpenAiVirtualModel`) is sent as its wire
model, and its attempts record the wire id. Budgets name the selector the client chose, so an
attempt on the row's own provider that sent the selector's wire id counts under the selector, and
only there. A combo row names the combo instead, so a combo child records the selector on its
attempt (`selectedModel`, set by `applyOpenAiVirtualModel` and persisted with the attempt), and that
attempt counts under it.
A row without attempts (standalone search) counts under its model without a `<row provider>/`
prefix (`rowModelId`), the routed id admission judged. A Devin search (`src/server/search.ts`)
logs the provider and model its route resolved, the selector as `requestedModel`, so a
`combo/search` row counts under the combo target that answered.

A Codex account namespace is logged as `openai-<namespace>` (`src/server/responses/request-prepare.ts`,
`src/server/search.ts`), which is also a valid provider name. So every row of a configured key
records the provider it was routed to (`routedProvider`, through `routedProviderField` in
`src/server/request-log-usage-row.ts`): `openai` for a namespace, the row's own provider otherwise.
`accountedIdentity` counts a namespace label under that provider, its model without the
`<namespace>/` selector. A row without `routedProvider` predates it. When the history import
meets one logged as `openai-<name>` while the config names a namespace `<name>`, it cannot tell
the namespace from a provider of that name, so the bucket keeps the logged name and is marked
`ambiguous` (a column of the bucket key). A budget counts an ambiguous bucket in `used` only when
both readings fall in it (a whole-key or model budget). Otherwise it reports the bucket as
`ambiguous`, in its own unit, and enforces nothing on it. An observed bucket of the same name is
counted as usual, so the provider's own usage and the ambiguous history stay apart. A store
recorded before the column existed (never released) is rebuilt by importing the ledger again.

The store is created the first time a key with budgets is read (management `GET`, `POST` or
`PATCH`, or admission). Creation records the current `usage.jsonl` size and identity in the same synchronous turn;
rows below that offset are imported into a staging table by a cooperative scan and merged in one
transaction, rows after it are recorded live, so nothing is counted twice. An import interrupted by
a restart starts over from an empty staging table, and so does one that meets a locked database
(`SQLITE_BUSY`/`SQLITE_LOCKED`), after a second. A ledger whose identity changed during the import
marks it `incomplete`. So does a row before the offset that the scan skipped (malformed,
schema-invalid or oversized, reported through `onSkippedRow`): the rows that were read are still
committed. A skipped row after the offset is live recording's, so it changes nothing.
Once the file exists every configured-key row is recorded, budgeted or not.
Until the import commits, every budget reads `unavailable: "importing"` with no measured `used`,
and closes what it covers with the temporary refusal ([Enforcement](#enforcement-through-the-scope)).
Admitting requests against a partial total would let a key spend a quota its history already used,
and calling the budget exhausted would send its holder to change a limit that may not need it.
`GET /api/keys` reports `budgetHistory` (`complete`, `importing`, `incomplete`), read after the
key views, so the request that creates the store already reports it.

A fresh read of a key's statuses loads the key's aliases once and groups its buckets by provider
and model once per distinct period start. Each budget then sums the groups it covers, directly or
through its own aliases (`budgetCountsBucket`), so a key costs at most four grouped scans however
many budgets it has. Budget statuses are cached per key, with those aliases, until a budget edit,
the earliest period reset, or 60 seconds. `recordApiKeyUsage` folds each recorded row's
increments into that key's cached statuses in place, through the same `budgetCountsBucket` and
with the same micro-dollar sums as a fresh read, so a busy key does not read the store again.
Statuses cached while the store was unavailable hold no consumption and are dropped instead. A
store that cannot be opened reports every budget as `unavailable: "storage"`, so the covered
destinations fail closed with the temporary refusal, and both reads and recording retry the open
after five seconds.
A row whose write fails, or that arrives while the store cannot be opened, is not dropped: its
increments are held in memory per request, and written before the next write or fresh read.
Until they land, the budgets of the keys they belong to read as `unavailable` and fail closed.
`addHeldOnce` writes held requests in one transaction and records their ids in `held_written`
(kept 30 days), skipping an id already there, so a retried or replayed write counts nothing twice.
Each change to what is held rewrites `api-key-budgets.unwritten.json` beside the store (request ids
with their keys, and held aliases), and the file is removed once nothing is held. A run that
finds the file replays it: an existing store reads those requests' rows back from `usage.jsonl`
by request id and writes them through `addHeldOnce`, and until that lands their keys' budgets
read `unavailable: "importing"` (`storage` after a failed replay, retried after five seconds). A
request the ledger no longer has (its append failed too) cannot be counted, so the store records
`held_lost`, `budgetHistory` reads `incomplete`, and the request stays in the file marked
`missing`: its key's budgets read `unavailable: "unrecovered"` across restarts until the operator
accepts the gap (`acceptMissingBudgetUsage` on `PATCH /api/keys`, `acceptMissingApiKeyBudgetUsage`).
A store created by that run leaves the replayed requests out of its import (`import_skip`), so the
replay counts them. A file that cannot be saved leaves the held consumption in memory only, with a
warning. A file, or a migration intent, that cannot be read or parsed does not say which keys it
held, so every budget reads `storage` and fails closed. Neither file is overwritten, and both are
read again every five seconds until the operator repairs or removes them.
A store created while consumption is held records the held rows' request ids as `import_skip`, and
its history import leaves those rows out: the held consumption counts them once, whether their ledger
append succeeded or not and wherever ledger retention moved them, and a restarted import reads the
same list, while the replay writes those rows. When the config home changes, held consumption and
aliases leave memory and stay in the previous home's file.
Migration aliases `carryApiKeyBudgetUsage` could not write are held the same way, written before
held increments, and keep their keys' budgets `unavailable` until they land.

## Surfaces

- `POST`/`PATCH /api/keys` (`src/server/management/provider-key-routes.ts`) accept the policy fields
  through `applyApiKeyPolicyInput`; a field not sent is untouched and `null` clears it. `POST` writes
  the policy with the key in its first save. Responses use `apiKeyPolicyView`
  (`src/server/api-key-budgets/view.ts`). `budgets` replaces the whole list, `[]` or `null`
  clears it, and a budget without an `id` gets one. `PATCH` ignores the read-only state a budget
  carries in a response (`used`, `unpricedRequests`, `periodStart`, `resetsAt`, `exhausted`,
  `unavailable`, `ambiguous`), so the `budgets` of `GET /api/keys` can be sent back with one entry edited.
- `GET /v1/key/info` (`src/server/api-key-budgets/key-info.ts`, dispatched with the other reads a
  key makes about itself by `src/server/index/key-scoped-reads.ts`, listed in `AUTH_MATRIX`) returns
  the presenting key's name, status, expiry, scope and budget statuses, never its id or secret.
- `ocx access key set` (`src/cli/access.ts`) adds `--disable`, `--enable`, `--expires`,
  `--budget`, `--clear-budgets` and `--accept-missing-usage`.
- The dashboard key detail (`gui/src/components/apikeys-workspace/`) shows consumption by model from
  `/api/usage?apiKeyId=`, budgets with progress, access and expiry editors, and a status action.
  A budget whose usage cannot be counted yet says so instead of showing zero, and ambiguous history
  is shown beside a budget, outside its progress (`ApiKeyBudgetsSection.tsx`). Usage lost in a
  restart offers to accept the gap.
  Its access and budget editors take destinations from `/v1/models` through `policyDestinations`
  in `gui/src/api-access-models.ts`, which counts an account-qualified `<selector>/<model>` row
  as the model its `policy_id` names, and a row published under an alias as its `native_id`.

tests/server/api-key-policies.test.ts covers status, periods, matching, input parsing, admission of
disabled and expired keys and recognition of their secrets, import without double counting, scope
exclusion and refusal bodies on Chat Completions and Responses, the temporary refusal while history
is imported and the accurate total after it, account-namespace rows against a provider of the same
name, the management API and `/v1/key/info`.
tests/server/api-key-budget-recovery.test.ts covers an unreadable unwritten file, held requests
missing from the ledger and their acceptance, a startup migration stopped after its config, an intent that cannot be recorded, and an earlier migration's pending intent, on another budget or the same one.

