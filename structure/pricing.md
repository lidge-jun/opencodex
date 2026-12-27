# Model Price Overrides

## Configuration and API

`ProviderCostOverlay` in `src/types/provider.ts` keeps four required base rates and an optional
`promptLengthPricing` discriminated policy: `automatic`, `flat`, or `custom` with a positive
safe-integer `thresholdTokens`, `gt`/`gte` comparison and four absolute alternative `rates`.
Absent policy retains legacy automatic context behavior. `src/config/schema/leaf-validators.ts`
rejects malformed/unknown nested fields on writes and copies only validated policy fields for
display, dropping an explicit `automatic` policy so absence is the single stored form of
Automatic; load degradation drops an invalid model row without losing the provider.

`src/providers/openai-tiers.ts` accepts these same rate and policy shapes through the shared
`validCost4` predicate in the pure `src/usage/user-cost-validation.ts` module when migrating
legacy `openai-multi` overlays. It rejects unknown row
fields and malformed policies, and preserves valid policies while rewriting model keys to `openai`.
`tests/adapters/openai/openai-provider-option-migration.test.ts` covers preservation and rejection.

`src/server/management/model-routes.ts` serves `GET/PUT /api/providers/{provider}/model-costs`.
GET and successful PUT receipts retain all four rates and the optional validated policy.
A `cost: null` write removes the entire model override. Writes retain atomic persistence,
rollback and sibling-model preservation. `tests/server/model-costs-prompt-length-pricing.test.ts`
covers persistence, receipts, reset, rollback and external edits.

`src/config/live-reconcile.ts` scopes explicit pricing PUT intent to one complete model row.
After recursive reconciliation under the config mutation lock, it reapplies that row (or its
deletion) and validates the final candidate before publication. This prevents concurrent mode
changes from mixing Custom fields into Flat/Automatic policies, and honors replacement even
when the submitted base rates equal the old baseline. Unrelated saves still adopt disk edits.
Both [Batch access settings](config.md) form one policy. OAuth adopts committed changes
immediately. A live save stages them on the candidate and advances the live policy and
baseline together after persistence. Pending edits win. Failed pricing PUTs and whole-config
rollbacks must preserve a later change to retrieval-only access.
`src/cli/models-runtime.ts` reads the complete policy in `cost` and projects only base rates in
`effectiveCost`. `set-price` reads the current row first and carries that model's policy into
the replacement row, so a base-rate edit never silently drops a Flat or Custom policy; its receipt
must echo the same policy, with absent and `automatic` treated as equal.

## Anthropic Fast on renamed routes

The adapter records a marker when it serializes `speed: "fast"` for the official Anthropic
Messages endpoint. Request and attempt estimates use that marker with confirmed Fast to look up
the existing Anthropic multiplier, including after a configuration rename or change.
The destination fallback leaves user price overrides intact. Standard, assumed Fast, and
third-party routes retain their previous rates.

## Claude 5.6

`src/usage/expected-prices.ts` records the published Claude Opus 5.6 and Sonnet 5.6 rates at
4 / 20 / 0.20 / 5 and 2 / 10 / 0.10 / 2.50 per million input, output, cache-read and 5-minute
cache-write tokens. Both cache-read rates are 0.05x input. Anthropic and Cursor rows are verified;
Devin and Devin CLI rows are verified-derived estimates because Devin's live catalog and
`modelCostData` table do not list either 5.6 id yet. Venice uses the numbers in its own 5.6 model
catalog. Cursor Fast pricing applies only to Opus 5.6 at 2x; the Anthropic Messages priority rule
does not gain an Opus 5.6 entry because that endpoint has no Fast mode for this model.

## OpenAI Flex

For OpenAI Flex the usage record preserves the exact wire model only when the official
key-auth Responses route serializes Flex. Single and per-attempt estimates use its
published rate only on an authoritative Flex echo. Operator rates and credit charges
take precedence; missing price bands and ambiguous cache writes remain unpriced.

## Ultrafast

`ULTRAFAST_PRICING_RULES` in `src/usage/expected-prices.ts` records OpenAI's published Ultrafast
schedule for the `openai` and `openai-apikey` routes: GPT-6.2 Astra and Sol at 3x Standard
before 2027-03-01 00:00 Pacific (`GPT62_ULTRAFAST_6X_FROM_MS`) and 6x from then on, GPT-6 Astra
and GPT-6.1 Sol at 6x. The multiplier scales every token bucket. `src/usage/cost.ts` selects the
step from `ServiceTierContext.pricedAt`, which `serviceTierContext()` takes from the logged row's
`timestamp`, so Logs (`costResult` in `src/server/management/shared.ts`) and usage totals
(`computeEntryCost` in `src/usage/summary.ts`) price a row by its own request time; without a
timestamp the current time applies.

Evidence is read per attempt from its own tier-outcome record, strongest first; a scalar tier copied from a parent row or the request context never selects Ultrafast, and the context contributes only the timestamp. An authoritative response tier decides: an
Ultrafast echo is `confirmed`, any other tier keeps Standard. An explicit `response-declined`
refusal keeps Standard. Otherwise an attempt whose adapter serialized `service_tier: ultrafast`
(`wireKind: "service-tier"`) is priced as `transmitted`: the estimate is marked `estimated` and
Logs shows the `service_tier_transmitted` reason. A tier the caller only requested never selects
the Ultrafast price. A long-context band stacks only where the catalog rule declares `stack`;
otherwise the Standard long-context price is reported with `priorityLowerBound`. Estimates carry
`serviceTierPricing` with the tier, multiplier and basis. When the Ultrafast rate prices an attempt it
replaces the Priority premium instead of stacking on it, including a canonical `priority` outcome
that a `fastWire` mapping serialized as `ultrafast`. `tests/usage/usage-ultrafast-pricing.test.ts`
pins the schedule boundary, the evidence order, mixed routes, the single premium and both read paths.

## Dialog and estimates

`gui/src/components/ModelPriceDialog.tsx` edits base rates plus Automatic, Flat rate or Custom
threshold pricing. Automatic retains catalog context rules with the saved base tuple. Flat skips
context adjustments; Custom replaces the catalog rule on both sides of its single threshold.
Parsing, draft building, per-field validation and receipt comparison live in the pure
`gui/src/components/model-price-cost.ts`; the dialog sends no policy for Automatic, validates
complete policy receipts before refreshing the model list and retains its uncertain-outcome/reload
flow. `gui/tests/models-price-editor.test.tsx` covers this behavior.
The comparison Select renders its menu inside the modal dialog so native modal inertness does
not block pointer or keyboard interaction with its options.

`src/usage/cost.ts` selects rates against inclusive `usage.inputTokens`, before subtracting cache
reads/writes for cost estimates; output is excluded from threshold selection. Alternative rates
apply to every token bucket of the request. Custom rates are standard-speed rates that stand in
for the catalog long-context rate, so a crossed threshold follows the catalog's
`confirmedPriorityRelation` for that model: `stack` (or no catalog rule) applies the Priority
multiplier once, `lower-bound` keeps the custom rates and sets `priorityLowerBound`, and
`exclusive` prices a confirmed Priority request from the base rates. Confirmation requirements are
unchanged. `customThresholdApplied` stays separate from the catalog `contextTier` marker and is
set only when the custom rates priced the request. Each Combo attempt selects its own tuple.
`tests/usage/usage-prompt-length-pricing.test.ts` pins boundaries, cached prompts, whole-request
rates, compatibility, Combo and Fast/Priority behavior.
It also verifies Automatic Haiku overrides at 99,999/100,000/100,001 inclusive prompt tokens,
including cache reads/writes and the inherited catalog band for both Anthropic OAuth pools.

## Credit-billed providers

A provider that bills credits reports a measured count instead of a token allocation, so
`src/usage/credit-billing.ts` owns the bounds and the billing basis that `src/usage/cost.ts`
attaches to an estimate. `providers.<name>.creditPriceUsd` is bounded to `0..1_000_000` by the
same predicate the config schema and load degradation use; a single attempt may report at most
`1_000_000_000` credits, and token pricing allows at most `1_000_000_000_000` tokens per bucket.
Bounding only one factor is not enough: `1e308 x 1e308` is `Infinity`, which `JSON.stringify`
writes as `null`.

A cost estimate therefore carries an optional `billing` field. `{ source: "provider-credits",
providerCredits, creditPriceUsd }` means the total is `providerCredits x creditPriceUsd` and the
four token component fields carry no allocation; a Combo reports it only when every attempt shared
one credit price, and reports `{ source: "mixed" }` when the attempts were billed differently, so
the parent total is real but its split exists only per attempt. A retained valid reading on an
older row can use the currently configured credit rate.
Credit estimates require a model price match and measured usage status. An invalid token
breakdown leaves `tokens: null` on a valid credit estimate and does not affect its amount.
The credit amount's estimated flag follows usage provenance alone.

`priorityLowerBound` follows the rate that produced each amount. A token-only Combo requires
every attempt to be a floor. A mixed Combo requires at least one token-priced floor and every
token-priced attempt to be exact or a known floor. An exact token leg requires a non-estimated
amount and observed cache detail. `src/usage/cache-provenance.ts` supplies the same observation
check to the estimator and Logs DTO. Credit charges are exact at the configured
price, so credit-only totals carry no floor marker. `gui/src/pages/logs-cost-format.ts` uses the
proxy's mixed-row marker and suppresses stale token-price markers and reasons on credit-only rows.
In a token-only conversation, every priced row must be a floor for the total to show `≥`.
When credit pricing participates, all included rows must have an exact amount or a known floor,
and at least one must have a known floor. A credit-priced row whose count or price
cannot produce a representable amount is unavailable with
`credit_cost_unrepresentable` rather than falling back to a token estimate. A missing credit reading
with no output is also unavailable because the charge is unknown. Combined attempts retain incomplete
credit evidence when any attempt lacks a reading and another has one, including a retry HTTP failure. The empty-completion and terminal guards count sent attempts even when the whole usage object is absent; their initial accumulator is not an attempt. A dispatched empty-completion retry that ends
after output with no terminal emits the existing `adapter_eof` incomplete outcome with combined usage.
Locally answered and unsent request-log attempts do not participate in credit completeness.
A token-priced row whose
normalized token count exceeds the bound is `invalid_usage`.
`tests/usage/usage-provider-credit-price.test.ts`, `tests/usage/usage-credit-ledger-regressions.test.ts`,
`tests/server/management-api-logs-metrics.test.ts`
and `gui/tests/logs-cost-credit-billing.test.tsx` cover the bounds, the mixed aggregation and the
rendered detail.

`src/usage/user-cost-overlays.ts` copies the complete policy into its versioned registry:
policy-only edits invalidate price memoization and usage caches; identical reloads remain stable.
`tests/server/model-costs-pricing-cache.test.ts` exercises warmed cache invalidation and reset.
These settings affect estimates, not upstream billing or official catalog price lists.

Only reported or estimated usage is priced by `src/usage/cost.ts`. Partial tokens on an unreported or unsupported attempt do not establish its full cost. `src/usage/summary.ts` marks a multi-attempt request unpriced when any potentially billed attempt lacks measured usage, including a `transport-ambiguous` send. A confirmed upstream refusal before generation without usage remains a known zero. Measured attempts retain their individual estimates.

Renamed Anthropic API-key providers inherit Fast opt-in for the official HTTPS origin with the root, `/v1`, or `/v1/messages` base path; `src/providers/fast-opt-in.ts` excludes other paths and credentials.

## Automatic prices and sources

Price resolution in `src/usage/cost.ts` runs in a fixed order and `MatchedPrice.source` records the
winner: `user` (`providers.<name>.modelCosts`, shown as manual) > explicit user price reference (`providers.<name>.modelPriceReferences`, evaluated before catalog and model-level fallback; resolves only the named compiled vendor row with `status: "verified-derived"` and leaves invalid/unknown references unpriced) > `expected` or `jawcode` (verified
official override, bundled jawcode bundle, expected overlay, jawcode model-level vendor price,
optional provider reference, shown as official) > `models-dev` > `openrouter` > unknown. The online
tiers run only where the model-level fallback would otherwise return null, and only when the caller leaves
`allowModelLevelFallback` on. A catalog price has `status: "verified-derived"`, so `estimated` is
true; `sourceRef` is the feed URL and `verifiedAt` the fetch time. A user price, including explicit
all-zero rates, is never replaced or scaled. Routing traces can identify an online price source,
but treat its amount as unknown for cost caps and scoring. Persisted usage rows capture any active
`modelPriceReferences` outcome at ingestion (`src/usage/price-reference-snapshot.ts`, `PersistedPriceReferenceSnapshot`) so historical totals keep their original estimate and previously unpriced rows are not retroactively repriced (`tests/usage/model-price-references.test.ts`).

### Provider pricing registrations

`registerProviderPricing` in `src/usage/provider-pricing.ts` installs a policy for one usage pricing
namespace. After the operator and local catalog lookups, it can map a model to an exact compiled
vendor row. The row's prompt-length band follows the reference. Tiers and multipliers that price
the route still use the routed provider and model. The reference lookup reads compiled rows only.
It does not use the referenced provider's operator rates, lookup hook or online catalog.
`skipOnlineCatalog` disables the online fallback for the namespace. A caller that disables
`allowModelLevelFallback` also disables reference lookup.

If a reference callback throws, the resolver removes the failing registration, logs a fixed
diagnostic once and continues with normal fallback. The removal invalidates memoized pricing
and usage totals.

If no rate resolves, `acceptReportedCost` lets request and attempt estimates use the USD buckets
in measured `OcxUsage.providerCost` with normalized tokens. A configured credit charge keeps its
existing precedence. The estimator uses the reported amount as received, without applying the
route's tier or multiplier. `src/usage/provider-cost.ts` validates the four nonnegative finite
buckets and their sum. The usage log retains valid charges on request and attempt rows and
aggregates them only when every dispatched send reports a complete charge. Retry and
continuation merges preserve that completeness rule even when a send has no usage object.
A continuation refused before its physical send owes no reading and leaves earlier charges
intact. The rule covers API-key and OAuth attempts.
Logs cost estimates expose `reportedCost: true` when the request or an attempt uses this
fallback. Reported-charge estimates have no matched token price. For a Combo, only attempts
priced with token rates contribute cache-detail and token-price explanations. Adding a reported
charge to a known token-price floor preserves the floor when the remaining token-priced attempts
are exact or have known floors.
Registering or detaching a policy changes `userCostOverlayVersion()` so memoized prices and usage
totals pick up the change.

### Online catalogs

`src/usage/price-catalog.ts` owns the two public lists. A model matches a row by
`priceCatalogKey`: only the known `cn:` channel prefix, case, dots versus hyphens and a `[...]`
suffix are normalized, while `:tag` suffixes (such as `qwen3:8b`) stay intact and a single
`vendor/` prefix is preserved so lookups require the claimed vendor to match the row's vendor (with
case and dashes normalized as in `src/usage/cost.ts`; doubly-slashed ids stay unmatched). Within one
source, two rows with the same bare key and different prices make the key ambiguous and store
nothing for it. models.dev rows count only for the model's own vendor providers (resellers are
ignored); its rates are already per 1M tokens. OpenRouter rows come from `data[]`, skip ids that
contain `:` (such as `:free`) or start with `openrouter/`, and multiply the per-token strings by
1,000,000. Rows with both input and output zero, or any invalid rate, are skipped. Lookup is
synchronous from `<configDir>/price-catalog-cache.json` (loaded lazily, a missing or corrupt file
means no catalog, and a source or row timestamp `Date` cannot represent is dropped so an online hit
never throws) and never touches the network.
`src/usage/price-catalog-version.ts` holds the version counter that
`userCostOverlayVersion()` folds in, so the estimate memo and the usage caches rebuild when a
snapshot changes. The unfiltered usage totals are the
exception: when the counter moves they compare the operator's price configuration and the answers their rows
used, and stay if none changed (`src/usage/price-answers.ts`, see [saved totals](usage-client-attribution.md#saved-totals)).

Refresh rules, all in the background and never on a request path:

- Daily: `refreshPriceCatalogs` replaces a source older than 24 hours wholesale. Concurrent callers
  share one fetch per source. A failed source keeps its previous snapshot and is not retried for 60
  seconds; the status carries a short error code and never a body. Fetches use `redirect: "error"`,
  no credentials, a 15 second timeout and a 32 MiB cap.
- Miss-driven: a model no tier could price is queued by `notePriceCatalogMiss`. All misses in one
  tick share one fetch per source (the feeds are whole-table GETs), and only the queued keys are
  merged into the existing snapshot, adding missing keys and leaving every other row alone. A key
  still unfound afterwards cools down for 6 hours (persisted in the cache file) and a source gets at
  most one successful miss-driven fetch per 6 hour window. Failed feeds remain eligible after
  their 60-second backoff rather than giving the memoized miss a 6-hour lifetime. The resolver
  returns null at once and the next lookup after a price is fetched finds it.
- `GET /api/models` and `GET /api/usage` arm the miss path and start the daily refresh;
  `POST /api/pricing/refresh` forces both sources and clears cooldowns. Under `NODE_ENV=test` nothing
  fetches unless a test injects a fetcher with `setPriceCatalogFetchForTests`.

`providers.<name>.priceMultiplier` (finite, greater than 0, at most 1000; absent means 1, stored
sparse) scales every non-user price for that provider's configured name. It is validated by
`priceMultiplierConfigError`, dropped with a warning by `sanitizeModelCostsForLoad`, and set with
`PUT /api/providers/{provider}/price-multiplier` (`{ multiplier: number | null }`; `null` deletes the
key; a provider removed while the body is read returns 404; the write rolls back when persistence
fails). `GET /api/providers/{provider}/model-costs` returns `priceMultiplier` when set. After an
uncertain write the dialog reloads the changed value without replacing the unrelated draft. A
configured provider is a subscription when its effective auth (`authMode`, else the registry) is
`oauth` or `forward`; unshadowed exact Codex account identities also count. The non-user prices
carry `apiEquivalent`. `refreshUserCostOverlays` collects the multipliers and the subscription set
and includes both in the change signature, so editing either bumps the version.
`src/server/management/model-row-price.ts` projects the effective price onto each non-combo
`/api/models` row as `price` (`manual`, `official`, `models-dev` or `openrouter`; absent when
unknown). `costResult` adds `online_price_catalog`, `relay_price_multiplier` and
`subscription_api_equivalent` to the estimate reasons.

Tests: `tests/usage/price-catalog.test.ts` (matching, parsing, cache),
`tests/usage/price-catalog-miss.test.ts` (miss, cooldown, merge),
`tests/usage/price-catalog-resolution.test.ts` (tiers, multiplier, subscription, reasons) and
`tests/server/price-catalog-management-api.test.ts` (both routes, load, row `price`).
