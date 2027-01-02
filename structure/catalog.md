# Model Catalog
For the official key-auth Responses endpoint, the ordinary routed speed picker advertises Flex only for exact models in the published Flex pricing table. Eligibility follows the final model adapter, including a provider-wide Chat adapter overridden to Responses by `modelAdapters`; a final Chat route does not inherit official Flex. Explicit wire and capability opt-outs still apply. Third-party gateways retain their own wire declarations; the catalog never treats Fast or Batch support as Flex evidence.
WorkBuddy AI discovery and account-scoped cache follow the [WorkBuddy contract](providers/workbuddy.md).
Activation-owned metadata discovery no longer refreshes known deadlines merely because quota snapshots age. See the [quota activation contract](providers/openai-tiers.md#public-provider-contract). Pool 2 discovery uses the [instance credential ownership contract](providers/anthropic-account-pool.md#discovery-credential-ownership). The retained writer uses an observed catalog's nonblocking runtime snapshot for effort diagnostics; it does not run a synchronous version probe. Unchanged clamp diagnostics follow the [effort-clamp observation contract](catalog-effort-clamp.md). Portable Rust-driven Bun contracts run in `.github/workflows/catalog-async-contracts.yml` on Linux, macOS and Windows.
Native result continuations and function-result injection follow [the mode-specific result and control contract](transports/streaming-health.md#experimental-native-function-result-injection); this surface does not infer upstream support or alter its defaults.
Explicit Codex CLI installation observation supplies no selected-runtime proof to catalog discovery or publication. See the [read-only observation contract](runtime.md#explicit-codex-cli-installation-observation).
Native steering follows [the shared WebSocket contract](transports/streaming-health.md#experimental-native-mid-turn-steering); this surface's defaults remain unchanged.

Catalog discovery remains separate from the Responses final-route [core module ownership](transports/responses.md#core-module-ownership).

The configuration-only [plaintext V2 contract](subagents.md#plaintext-v2-agent-messages)
is scoped to canonical ChatGPT Responses forwarding; other source-area behavior described here is unchanged. CLI installation inspection reason codes, including Windows deferral, follow the [runtime inspection contract](runtime.md#lifecycle).

Shared parsing and streaming follow the [request-copy](transports/byte-accounting.md#request-copy-accounting) and [stream-buffer accounting](transports/byte-accounting.md#stream-buffer-accounting) contracts. Response-attached WebSocket telemetry follows the [stage record identity contract](transports/responses-wire-shapes.md#passthrough-sse-stream-shapes-314).

## Remote catalog HTTP proxy routing

`src/codex/catalog/remote.ts` permits loopback HTTP only when Bun fetch has no effective HTTP proxy or a matching NO_PROXY bypass. Its local matcher follows [Bun fetch semantics](https://github.com/oven-sh/bun/blob/744846f844374847c902b5e7fd59b4342a51ef99/src/dotenv/env_loader.rs#L369), including non-empty lowercase-variable priority, ASCII whitespace, literal host/port comparison and bracket-preserving IPv6. It does not normalize URL-shaped bypass entries, paths, wildcard prefixes, trailing dots or Unicode whitespace, and leaves the broader WebSocket proxy grammar unchanged. It refuses before authentication headers and fetch with a content-free `insecure_http_refused` error. ALL_PROXY and HTTPS-only settings do not affect HTTP acquisition; HTTPS and existing redirect, size, validation and coordinated-installation contracts are preserved. tests/codex-integration/catalog-remote-pull.test.ts covers these routing and non-disclosure boundaries.

Accounts added through the [Orca import](codex-home.md#orca-source-owned-account-import) remain
validation-pending. Import alone supplies no entitlement evidence for the model catalog.

## Shared catalog
Discovered pricing ignores a `currency` descriptor only when it is three uppercase ASCII letters and a `unit` descriptor only when it is `per_token` or `per_million_tokens`. All other fields retain rate classification: any positive numeric rate means paid, otherwise unknown values mean unknown, and a complete zero prompt/completion pair means free. `src/codex/catalog/model-hints.ts` normalizes a positive boolean `tool_calling` capability (as published by NanoGPT) to `tools`, so routing and client exports use the same evidence. False or missing declarations do not establish positive support. `src/server/models-capabilities.ts` preserves the legacy `/v1/models` negative reasoning signal for an explicit empty effort ladder when no reasoning, thinking-toggle or effort capability is declared. Explicit capability axes take precedence; a declared thinking toggle or reasoning support remains available with no effort rungs. This compatibility projection does not change Codex ladders, Claude thinking discovery, client exports or request wire policy.
Vision-sidecar attachment metadata is projected after provider discovery/cache reads in `src/codex/catalog/routed-gather.ts`. The gather captures `visionSidecar.enabled !== false` before awaiting discovery, and `src/codex/catalog/gather-capture.ts` includes that effective flag in the flight key. Provider TTL/stale rows exclude synthetic sidecar image input; custom rows and synthesized combo members use the same captured switch. Explicit/native image modalities remain intact, and enabled advertisement retains the existing config-based consumer predicate without probing credential availability. An effective Vision switch change through `src/server/management/sidecar-settings-routes.ts` invokes the catalog-only management funnel after persistence to publish both catalog and cache; incomplete work is exposed as `catalogRefreshPending` without claiming client reload. Coverage: tests/codex-integration/catalog-vision-sidecar-disabled.test.ts and tests/vision/sidecar-settings-vision-catalog.test.ts.
Custom-provider missing windows use [source-labelled vendor estimates](catalog-vendor-context.md) only when the provider opts in with `inferContextWindow: true`; these remain distinct from asserted routing capacity. Registry context seed capture preserves [configured window precedence](catalog-vendor-context.md): provider-wide limits bound seed defaults, explicit per-model windows win, and smaller observed limits remain authoritative.
Static policy and observed catalog evidence are separate authorities. Antigravity grouping and selection projection follow the [discovered effort-family contract](providers-and-adapters.md#antigravity-effort-families). Refreshing Antigravity discovery unions enabled models from usable accounts through `src/codex/catalog/antigravity-discovery.ts`; credential resolution, final-send, and publication checks retain each sibling's config-root, provider cache-generation, and full credential snapshot authority. That authority also requires the active account to remain usable with the credential discovery sent, so a needsReauth, pause, expiry or replacement of the active account stops later sibling refreshes and sends (tests/adapters/google/antigravity-routing-carry.test.ts). A sibling waiting for its OAuth refresh lock rechecks root/cache authority before token dispatch; an already-dispatched rotation still persists under the credential CAS. Because discovery resolves siblings with `requireUsableAccount`, the generic and xAI refresh paths in `src/oauth/index.ts` also recheck `needsReauth` under that lock, and the resolver rechecks it before adopting a refresh result, so a sibling marked for reauthentication while it waited sends neither its refresh token nor a bearer. Callers that do not require a usable account (explicit refresh, login, the token guardian) keep refreshing such an account; one that joined a usable-only refresh retries as its own owner. Each account publishes its own roster; active and sibling discovery capture observation order before sending, so delayed publication cannot erase a later inference denial. Active publication also rechecks the captured credential generation. An observed-only gather does not probe siblings.
`src/providers/resolved-model-policy.ts` resolves and freezes only registry/operator static facts,
hard wire pins, aliases, and explicit false/empty declarations. Discovery responses, generated
metadata, cache freshness, availability, credentials, account state, quota and health never enter
that result. A catalog consumer may pass observed context, max-input, or max-output values to the
resolver's call-local limit projection; the lower observed/static value wins, and an observed value
may fill an absent static one only inside that call-local projection — the frozen static policy is
unchanged and never widened — max input never exceeds the resolved context window, and the
projection mutates neither input. Gather admission freezes an enriched provider
snapshot and prepares its shared static policy once per provider before discovery. Per-model hint projection
reuses that immutable policy, so no post-admission registry read can change a running gather flight. Anthropic OAuth discovery in `src/codex/catalog/provider-models.ts` rechecks pause, selection, and bearer generation at dispatch and after outbound DNS. A superseded flight uses configured models without sending. For xAI OAuth, warning deduplication distinguishes [Legacy privacy mode](providers/xai-grok.md#legacy-privacy-mode-403) from a generic 403, and the discovery status API retains the HTTP status. Concurrent observations are ordered at headers. Once a newer observation publishes, an older body cannot overwrite status or restart a cooldown. Failed gathers select fallback rows after reading the body so the rows reflect the current cache revision.

Policy is keyed by the final upstream wire model. Public alias and virtual-model identities remain
diagnostic/catalog provenance and must be resolved before policy capture. Exact nonempty explicit
input-modality declarations outrank the registry/config modality map; an empty declaration
falls through to that map. `src/routing/capability.ts` also reads exact `modelCapabilities` modalities before legacy vision hints and provider-wide defaults, matching runtime image eligibility.
Anthropic numeric point releases inherit the nearest configured family context window before the
provider-wide fallback. Exact model output limits precede the provider default output limit. For Azure OpenAI destinations (`*.openai.azure.com`), `src/providers/azure-model-metadata.ts` refreshes public models.dev Azure metadata during discovery under a two-second/16 MiB budget, coalesces callers per resolved config directory, caches for 24 hours, and keeps stale data offline. Snapshot, in-flight refresh and retry cooldown state are isolated by that directory; discovery admission captures that directory and threads it through refresh and all later hint lookups, including cached rows, configured retention, custom rows and combo members. Azure provider-result TTL and stale caches store only upstream rows; fresh, stale and cooldown reads apply root-specific metadata and configured retention after retrieval. Public metadata fetches reject redirects. `src/providers/derive.ts` merges published Azure fields over bundled Azure/vendor hints by exact or case-insensitive model id. Shared catalog hints fill missing input modalities and context/output limits, while explicit declarations, reported modalities/limits, sidecar coverage and configured caps retain precedence. Azure inference flags alone do not imply vision. Generation never fetches this snapshot, static policy remains unchanged, and arbitrary deployment aliases receive no guessed metadata.

`src/codex/catalog.ts` builds a shared Codex-shaped catalog for CLI, TUI, App, and SDK. It:

- preserves native OpenAI entries from the live catalog or static fallback, and emits
  gpt-5.6 natives from the pinned upstream models.json snapshot
  (`src/codex/data/upstream-models.json` — exact per-slug ladders: luna has no ultra); When native OpenAI rows are included and the final catalog has an ordinary bare native row other than Reserve (hidden rows count), `src/codex/catalog/control-plane.ts` separately preserves exactly one hidden `codex-auto-review` row or backfills its pinned metadata, including Low and the exact upstream ladder. It receives the ordinary native multi-agent projection but bypasses native synthesis, account cloning, picker/featured ordering, reasoning-ladder clamps and reviewer override stamps; Reserve-only/native-less catalogs omit it, and the final effort clamp removes persisted orphan reviewers; public lists and subagent rosters exclude it. The dependency-free `src/codex/control-plane-models.ts` shares the exact id set with the router without expanding visible native replacement authority;
- reads pinned native rows only through `pinnedNativeModelRows()`
  (`src/codex/catalog/pinned-models.ts`): the codex-rs snapshot first, then rows from
  `src/codex/data/roster-pinned-models.json` whose slug the snapshot lacks. The roster file holds
  verbatim rows the codex-rs snapshot lacks (`gpt-6-sol`/`gpt-6-luna` from the 2026-09-23 roster,
  `gpt-6.1-sol` from openai/codex `models.json` after #49318 and `gpt-6.1-terra` from that file on 2026-10-27, plus GPT-6.2 from #62106 and GPT-6.3 Astra from #67276), so a wholesale snapshot re-pin
  never erases them and a snapshot row for the same slug always wins;
- excludes retired `gpt-5.3-codex-spark` from native fallback, observed/cache rows, and
  account-selector projections, including retained sync and native restore;
- upgrades either an observed selector-qualified `*/gpt-daybreak-blue-latest` account row or an
  explicitly configured canonical `openai/gpt-daybreak-blue-latest` Codex-forward row from the
  pinned Sol capability metadata while preserving the Daybreak selector. The [Codex account contract](providers/openai-accounts.md#model-and-wire-identity) governs the concrete wire model and Blue program for each credential;
- clones a native template for routed `provider/model` entries without its `comp_hash`, and clears
  copied or synthetic hashes on opencodex rows kept during degraded discovery (#5796). Unknown
  compatibility is `null`: Codex's hash-change trigger requires two non-null, unequal hashes, so
  native/routed switches do not compact merely because of a synthetic marker. Native rows and
  Codex-forward aliases keep upstream hashes; foreign rows keep valid hashes. Token limits are unchanged;
- forces strict Codex catalog fields required by the current parser in `src/codex/catalog/catalog-read.ts`. That module preserves model arrays verbatim, including id-only rows used for prompt text and reasoning-summary support, and treats non-array model collections as unavailable. `src/codex/catalog/parsing.ts` re-exports those names. `src/codex/catalog/native-instructions.ts` accepts a native row whose prompt is only in `model_messages.instructions_template` and whose `comp_hash` is absent, the shape current Codex ships and writes to `models_cache.json`; carried observations, Reserve sources and a catalog or template taken from that cache gain the derived `base_instructions` that older Codex clients require, and rows without a prompt, ladder or known shell stay rejected (tests/codex-integration/day0-native-models.test.ts). Native provenance in `src/codex/catalog/native-priority.ts`, live native-slug discovery and template selection validate rows locally; baseline priorities must be finite numbers and retained source ranks must be valid. Live discovery tolerates malformed optional provenance without repairing its files. Bundled-catalog validity still rejects non-object rows; retained sync keeps its existing null-row rejection in native recovery before provenance is read;
- hides `disabledModels` without blocking direct routing by default (routed ids are excluded; account-qualified native ids hide only that row; bare native ids hide the bare row and all account clones and drop the family from raw `/v1/models`). Explicit `omitDisabledNativeModels: true` omits disabled native rows in convergence, retained sync, cache and Codex-shaped HTTP discovery through the existing native-alias suppression set and `src/codex/catalog/native-omission.ts`;
  `src/codex/catalog/native-template.ts` captures the supported native source before omission in root field `opencodex_native_inheritance_template`, independently of emitted rows. Upgradeable evidence passes through the writer's native upgrade, normalization and runtime effort clamp before that row is omitted; the retained replacement matches the flag-off native result. Non-upgraded evidence stays pristine for byte-idempotent builds. Repeated builds validate retained evidence with the same supported-slug, instructions and non-routed provenance rules; absent or invalid evidence preserves existing null-template behavior. `src/codex/catalog/bundled.ts` applies strict native normalization to retained templates on request-time reads, matching emitted native sources including JSON property order. Omission removes orphan control-plane reviewer rows when no ordinary native remains. Routed bytes remain equal with the flag on or off;
  omission defaults off, existing native-alias omission remains independent, and direct routing, pristine recovery and no-op sync mtime behavior are unchanged. Coverage: tests/codex-integration/catalog-omit-disabled-native.test.ts;
- applies exact provider/model compatibility exclusions after live discovery and metadata
  augmentation, so upstream-advertised but uncallable rows—including retired aliases retained in
  generated metadata for historical accounting—never enter dashboard or Codex pickers;
- strips native-only service tier and WebSocket metadata unless the final routed provider/model
  explicitly enables the verified OpenAI-compatible service tier;
- backs up the pristine catalog once per catalog: the copy is keyed by a hash of the [config-resolved catalog path](config.md#config-injection)
  (`catalog-backup-<id>.json`), and the legacy unsuffixed `catalog-backup.json` is retained in
  addition for the default catalog, so a restore resolves the backup for the catalog it is restoring
  rather than assuming a single file; restoration omits retired bare and trusted account-qualified
  native rows from the output without rewriting the pristine backup or unrelated snapshots. Hub stops retain the unbound server catalog for `/v1/catalog` across restarts. Catalogs still bound to local Codex receive native cleanup. Explicit restore and uninstall still clean it;
- on a delayed stop retry, reacquires the config lock before the catalog permit within the same delay budget. A config symlink must still resolve to the same target. An unchanged recovery journal may remain. Both backup restoration and row cleanup recheck ownership, routing, journal and target version before the atomic rename. The Windows read-only repair compares content, file identity, size and modification time because clearing the attribute changes `ctime`. A non-cooperating writer can still race the final check and rename.
- invalidates `$CODEX_HOME/models_cache.json` when model visibility changes.

Per-catalog hashed backups are recorded only after `src/codex/catalog/parsing.ts` writes or `src/codex/internal/catalog-writer.ts` publishes a new one;
preserving an existing file never registers it, even when its deterministic name or bytes match. Retained sync initializes metadata in an empty
root before publication without claiming the hashed path, and publication attempts to record ownership before temporary-file cleanup, whose errors stay visible;
a root with missing or invalid ownership metadata leaves the new backup unregistered, so uninstall reports it as a residual.
Recorded paths keep their ownership; unrecorded pre-ledger backups remain residuals (after stopping OpenCodex and any needed restore, review and
archive those exact paths, then remove only confirmed obsolete backups, never by glob). Legacy fixed-name manifest entries are not migrated by
this rule, and uninstall keeps the [manifest validation and residual reporting contract](config.md#restore).

Cache invalidation reports an unchanged derived cache separately from a failed rewrite. `ocx sync-cache` treats identical bytes as a successful no-op, preserving the cache mtime and avoiding a needless app-server restart; malformed catalogs and write failures remain errors.

`src/codex/catalog/model-visibility.ts` excludes disabled providers, including custom rows. `src/codex/catalog/gather-capture.ts` leaves disabled providers and every `adapter: "jev-decision"` decision-service row out of the gather flight, so a decision row's `defaultModel` or `models` never becomes a routable catalog row and its endpoint is never probed for `/models`. `src/codex/catalog/routed-gather.ts` does not inherit their configuration into custom rows. HTTP discovery, startup/explicit sync (`src/codex/catalog/retained-sync.ts`), and client exports (`src/server/management/model-rows.ts`) apply new-model policy before publication. `src/providers/new-model-policy-runtime.ts` commits authoritative arrivals, automatic disables, and `admit` selection additions together under the config mutation lock, without rewriting an unchanged roster; `adoptPersistedModelDiscovery` moves admitted selections into the live config and its merge baseline together, so the running catalog shows them and a later save keeps them. It rechecks provider inventory and cache revisions and refuses publication on failed persistence. Retained sync reconciles after catalog evidence revalidation, preserving K-to-C lock order. Exports recapture their snapshot after committing discovery; superseded gathers only project policy onto a detached copy and retain no preview. Supplied rosters and read-only previews do not reconcile. Synthetic configurations only project their own state. File-backed configs retain their load provenance when their inventory diverges from disk. Read callers can opt into a detached policy projection when drift predates discovery: management renders its disabled rows, while other shared-fetch consumers receive only its visible rows. The projection copies discovery state, disables, and provider selections, leaving live config, disk, and the live merge baseline untouched. Writer callers still refuse stale publication; reload or explicit adoption is required before retained sync can commit. A success superseded by a newer observation can still feed `GET /api/models` and `GET /v1/models` through that detached projection, including the policy for arrivals in its own roster. Writers require current cache revisions. Inventory changes during discovery, changed config homes, and failed persistence still refuse publication. Discovery absorbs arrivals/reappearances without advancing removal grace; convergence retains removal accounting. Live-roster overflow is independent of removed history, which retains at most 2,000 ids in removal order, evicting the oldest first and ids the user disabled last. The active list is also capped at 2,000: past it, absent ids move to history even on reads. `separateLimits` marks a baseline saved under these rules. The first refresh of an unmarked baseline that the former combined limit had frozen takes the current roster as known, so it hides, announces and admits nothing. Rediscoveries leave history, and unknown ids already disabled by the user are absorbed without announcing or admitting them. Bootstrap, custom rows, explicit selections, and degraded discovery retain the pure policy rules. Coverage: tests/server/server-new-model-policy-arrival.test.ts (HTTP), tests/codex-integration/codex-sync-new-model-policy.test.ts (startup/sync), tests/server/model-export-new-model-policy.test.ts (exports/previews), and tests/providers/new-model-policy-runtime.test.ts (persistence/concurrency), and tests/codex-integration/model-visibility-management-api.test.ts (drifted read projection).

`src/providers/model-policy-choices.ts` records the length and digest of the automatic suffix against each provider-local list. Matching lists retire automatic choices outside active and removed history even on a refresh with no new arrivals. Recorded effort-family membership preserves selected wire tiers through removal grace and history. Manual and legacy entries remain intact. HTTP discovery and management or background convergence save changed provider selections together with receipts, including replacements of the same length. Convergence checks the generation and saved policy again under the config lock. A late conflict reports a retryable admission failure with the catalog write accounted for. An unedited, armed picker can adopt the winning choices for the next gather. For both HTTP discovery and convergence, a post-publication failure still reaches the caller. Only an exact disk match for the current attempt advances the running view and its merge baseline. A new mutation attempt discards any earlier tentative choices. The bounded removed-model history in `src/providers/new-model-policy.ts` keeps or drops the tiers of one effort family together, so a family with one disabled tier stays visible when it returns.

Custom rows replace discovered rows that encode to the same Codex-facing slug. For a provider whose captured discovery declares an order (`preferFirst`), `src/codex/catalog/routed-gather.ts` puts the replacement in the discovered row's slot; every other provider keeps discovered rows first and custom rows after them, as before. Coverage: tests/codex-integration/catalog-custom-ordering.test.ts.

On the default `opencodex-catalog.json` path, sync deliberately uses two catalog sources: Codex's bundled catalog supplies a current native entry template, while the actual on-disk catalog supplies the rows being merged. `src/codex/catalog/bundled.ts` treats unsupported bundled-model commands, spawn failures and structurally invalid model rows (null, arrays or other non-objects) as unavailable in both synchronous and asynchronous loading, preserving the existing catalog fallback. On macOS, when discovery ends on the bare `codex` sentinel because it found no CLI, the same loader also probes the known ChatGPT.app locations from `src/codex/mac-app-bundle.ts` before reporting unavailable (#8360), so `ocx connect status` readiness can report the bundled CLI's ladder when the bundle identity gate could not classify it; the candidate list grants no trust, and an unverifiable bundle still yields null because every execution passes the exec-boundary checks. This split is
required because empty or partial provider discovery must preserve routed entries and genuine user-native rows from the file that will be overwritten; a bundled catalog never contains those rows. Retained sync and evidence-bound convergence
share an explicit observed-state merge policy and resolve unbanded priorities through the [native source-priority contract](subagents.md#native-source-priority), including live/published/cache parity. A configured custom catalog remains the native
metadata/template authority even when a bundled-catalog memo is warm. Both paths may use an admitted matching bundled memo only as installed-runtime capability evidence to remove unsupported reasoning efforts; convergence never probes Codex
itself. For a managed local Codex client, the default-on scheduler in `src/codex/catalog-auto-refresh.ts` settles bundled runtime and authenticated Codex roster observations before admission, using dynamic imports, a 15-second source wait and asynchronous selected-runtime/model probes. Request metadata and templates use the same-selection last confirmed bundled memo, refresh its runtime observation every 15 seconds without awaiting it, and fall back to existing catalog/cache sources while a cold or changed selection settles. The bundled evidence keeps its 60-second freshness bound for convergence; failed request-triggered refreshes retain confirmed rows with a 60-second retry cooldown. Shared flights have a 45-second aggregate deadline, cancel obsolete selections and reject late catalog or runtime persistence after observed input/epoch changes. Explicit CLI synchronous loading and compatibility checks remain synchronous. Retained sync settles the async source before reading the content and evidence it later revalidates. Source failure uses existing evidence, while a stopped generation cannot start the next source or converge. A changed set records `reloadRequired` through `src/codex/catalog-refresh-status.ts` for observed running app-servers and logs one content-free restart hint; a no-op keeps it while processes remain stale or the restart observation is unknown and clears it when they are fresh or gone. An unmanaged non-sibling hub instead runs Pool-only discovery and returns before local convergence unless explicitly enabled. An unmanaged standalone install that has not set `enabled: true` runs the provider discovery of GET /api/models and stops there. It never starts Codex and never writes to or creates CODEX_HOME. When a combo needs native models, it can read catalog metadata there and the stored Codex credential that a cached account roster belongs to. Explicit `enabled: true` keeps the existing local convergence, which gathers provider models itself. An unmanaged connected client or sibling without that opt-in does nothing, because the Home or the live owner discovers models. Automatic refresh never restarts processes. Hub catalog downloads use `src/server/catalog-download.ts` to append missing discovered native rows through the canonical entry builder without writing the host catalog. Both management and data-plane routes share this projection. It preserves routed/custom rows, applies native visibility, omission and context policy, strips account-specific entitlement metadata, and hashes the projected bytes. Link freshness shares this projection and keys the file-stat cache by hub discovery generation and public projection policy, so discovery and config changes update the revision even without a disk-catalog write. Existing finalized rows remain unchanged; an absent catalog still returns 404 rather than replacing a client catalog with a partial discovery-only stub. Coverage: tests/server/api-catalog-route.test.ts. A changed set first notifies the data-free link slot `setCatalogAutoRefreshLinkFanout` (registered only while a Home has links; [remote link](remote-link.md)) and then runs the client fan-out the server lifecycle registers through `setCatalogAutoRefreshClientFanout`; it refreshes only already-connected clients ([integrations](clients/integrations.md#owned-catalog-convergence)), binds each delivery to the newest unrevoked server owner and stops with the generation or that owner's revocation or release, refuses configuration drift except Desktop applied-marker updates, and logs only a failure count; tests/codex-integration/catalog-auto-refresh-client-fanout.test.ts covers it. tests/codex-integration/catalog-auto-refresh-scheduler.test.ts covers these boundaries. `src/codex/catalog/bundled.ts` and `src/codex/runtime.ts` prefer the recorded native `launcherPath` from validated schema-2 PATH-overlay state within their shim candidates, retaining legacy candidates and other priorities. `src/codex/features.ts` follows that backing only when the selected wrapper matches validated state; it never probes unrelated installations. Overlay state and activation follow [the runtime lifecycle contract](runtime.md#lifecycle).

Custom Astra and Daybreak rows acquire native identity -- Responses Lite, multi-agent, context
windows, display names -- only through the canonical `openai` forward destination and explicit
capability-source predicate. Catalog-advertised reasoning lists are a narrower bound: when a
custom row's model id has pinned native capability metadata, the shared producer intersects an
explicit declared ladder with that pinned list even on an arbitrary gateway such as
`YYLJ/gpt-6-astra`. Desktop validates the model id, so `none` and `minimal` must not survive on
those catalog rows. An explicit empty list remains empty; a nonempty incompatible list falls back
to the native default singleton. A default must belong to the projected list. Full native identity
is still not inferred from a GPT name. Stored configuration and native capability maps are
unchanged. Request-time native effort clamps remain canonical-forward only.

For ordinary routed rows, the public builder in `src/codex/catalog/build-entries.ts` and shared merge use `src/codex/catalog/configured-tiers.ts` to project Ultra Fast from an eligible captured service-tier wire explicitly mapping `ultrafast` to `ultrafast`. Live `/v1/models?client_version=...` discovery and both writers use the current declaration for the exact routed slug and deny conflicting duplicate claims. Live rows import no persisted operator tiers. Generated choices carry an exact-slug ownership marker so declaration withdrawal removes stale generated tiers even with operator retention enabled. Publication leaves the default unchanged. Coverage: tests/codex-integration/configured-ultrafast-picker.test.ts and tests/codex-integration/ultrafast-live-catalog.test.ts.
Separately, `src/codex/catalog/operator-tiers.ts` preserves a hand-supplied Ultra Fast tier from the exact persisted routed row only when `ultraFastTier` is enabled. Baselines and native templates cannot supply it. Current configured capability takes precedence; previously generated tiers cannot become operator evidence. Both overlays run after admission, preserve Fast policy and never create rows. Disabling `ultraFastTier` removes only independently supplied operator tiers; disabling the wire declaration removes generated ones. Operator defaults are retained only alongside an independently supplied tier declaration. Coverage: tests/codex-integration/ultrafast-tier-honesty.test.ts.
When `ultraFastTier` is enabled, `src/codex/catalog/native-ultrafast.ts` appends the documented `{ id: "ultrafast", name: "Ultrafast" }` descriptor to `service_tiers` and `"ultrafast"` to `additional_speed_tiers` on bare and trusted account-bound `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6.2-astra` and `gpt-6.2-sol` rows, after the existing Fast tier and only when no Ultrafast entry is present. Codex uses the configured `model_catalog_json` to populate the picker. The row's `opencodex_generated_service_tiers` marker records each field this projection fills. For a trusted account-bound row, confirmed cache-only roster evidence for its configured account that omits the model also withdraws the generated choice; unknown evidence keeps switch-driven behavior, and later evidence can restore it. Bare rows and operator-written or edited descriptors remain untouched by that observation. Disabling withdraws only the marked fields. Coverage: tests/codex-integration/native-ultrafast-picker.test.ts. Combo rows and aliases derive picker tiers from their concrete members' captured capabilities under either capability policy (`src/codex/catalog/aggregation.ts`). With any `speedTiers` declaration, the picker offers each tier allowed and supported by at least one member. With every declaration omitted, it offers the tiers shared by all members. Ultrafast needs an exact routed wire mapping or a supported canonical Codex destination with the native opt-in. This projection feeds live discovery and both disk writers. JEV decision-owned mode suppresses the speed choices because its initial dispatch removes the caller's service tier. Client mode uses the ordinary Combo policy. Provider access still determines whether a sent tier is accepted.

The observed-state merge tracks the current invocation's freshly generated custom row objects
after detaching its inputs. Those rows already own their complete reasoning projection, so the
merge does not append `max` again. This also keeps a generic none-only custom row none-only;
ordinary retained provider rows still receive the existing mock-tier policy. A persisted custom
marker alone never grants this exemption. Both gather entry points, retained sync, management
convergence and direct Codex model discovery use the same producer. The legacy runtime effort
union clamp remains separate; it is not a per-model or per-client-version grammar oracle.
Before combo derivation, an explicit custom-model context, modality, reasoning, or tool-mode declaration overlays the matching provider member in the private combo input map. A combo target whose `provider` is a configured Codex account namespace borrows the canonical `openai` provider's discovered or native catalog member and keeps the selector as its target key, so namespace-paired accounts of one model still derive one combo row. This keeps a combo's advertised intersection aligned with the final custom row without changing the provider-native row or inventing capabilities for other models. Public custom-row materialization and routed-slug deduplication remain the final catalog owner's responsibility.
Codex's native `ultra` mode is preserved and is not a literal API wire promise.

Shared HTTP discovery saves published rows before configuration overrides in `live-model-rows.json` through `src/codex/live-model-rows.ts`. The same destination hash, captured home and active OAuth account must still match. Kimi Coding and WorkBuddy use separate catalog authorities and never read or write this file. A successful empty list replaces the previous list. The store keeps whole provider lists, giving newer updates priority within 256 providers and 8 MiB. A malformed or oversized file is ignored as a whole and rebuilt on successful discovery.

Without an in-memory list, a network failure, HTTP 408, 429 or 5xx, or an invalid response permits fallback to saved rows alongside the configured models. Discovery applies current hints and derives dated aliases before adding missing configured rows. An HTTP 401, 403 or 404 on any page, including later Vertex pages, leaves only configured rows on a cold start. A superseded request cannot use another request's failure to load saved rows. Cooldown reads use the winning failure. Disk fallback remains degraded and supplies no live cache entry or policy authority.

Selector decode hints are identity evidence and nothing else. `knownModelIdsForProvider` unions the configured models, the registry's static list, the native ids the registry's classified model-keyed maps name (`src/providers/registry/model-ids.ts`), the last-known-good discovery cache and custom model ids, so an id declared only in a policy map still round-trips through an encoded selector. A hint publishes no catalog row, grants no availability or entitlement and confers no transport authority: the registry transport identity is checked before hints are read, and an ambiguous selector is still rejected rather than guessed.
After a restart that cache is empty. `src/codex/live-model-ids.ts` keeps the ids of each provider's last published live list that a cold router would misread, those with a slash or a `--`, in `live-model-ids.json`, tied to a hash of the base URL, the active account for sign-in providers, the effective discovery profile and its invalid-row policy. Strict standard discovery retains its original hash. Switching to or from `skipInvalidRows` requires a fresh listing before the router reuses saved hints. Ids that share an encoded form are left out, and a damaged or oversized file is ignored as a whole. While no live list exists, the router decodes with them only when no known id, alias, retained id or display-name key explains the request, and never for a policy, combo or redirect target. They also stop a real `x--fast` from being read as a synthetic row. They are not known ids, so they list nothing, claim no alias and block no custom model (tests/routing/router-slash-id-after-restart.test.ts).
When account selectors are enabled, the sync path may also observe exact, visible, API-supported
OpenAI-family ids from Codex's user-owned catalog/cache. Only rows with native catalog provenance
are trusted; unknown ids are carried through startup cache invalidation as hidden observations and
are emitted only as selector-qualified rows whose account provenance matches. They never expand
the bare native or API-key model list. This keeps account-scoped upstream ids such as
`gpt-daybreak-blue-latest` callable without treating them as a static release allowlist.

Configured natives widen the bare list without a release: eligible bare `gpt-*` ids under `providers.openai.models` on the canonical Codex forward provider join the shared registry in place (`src/codex/catalog/native-models.ts`). Each borrows the pinned `gpt-6.2-sol` row under its generated name, takes `NATIVE_GPT6_CONTEXT` (272,000 / 872,000), and is ungated. Built-in, retired and reserve ids never register. `src/config/derived-registries.ts` filters the config and refreshes registration on load, persist and reconcile; removing a configured id unregisters it unless it is also discovered. Configured natives have no roster-absence routing preference or main-drain sentinel and cannot be combo `nativeAlias` targets because schema validation precedes registration. When a configured id later gains its own pinned row, sync promotes a retained fallback that earlier releases wrote from an older Sol template (gpt-6.2-sol, gpt-6.1-sol, gpt-6-sol): it matches the generated name and that historical description, every borrowed field equals the template, build-derived fields hold the exact values those builds wrote, and no field was added (`isUnchangedHistoricalConfiguredFallback` in `src/codex/catalog/metadata.ts`). A fallback with any user edit is kept. Covered by tests/codex-integration/configured-native-models.test.ts, tests/codex-integration/gpt62-configured-fallback-promotion.test.ts and tests/codex-integration/gpt63-configured-fallback-promotion.test.ts.

Authenticated discovery also widens the set: after a successful nonempty roster fetch, `src/codex/model-entitlements.ts` passes full eligible rows to `src/codex/catalog/discovered-natives.ts`. Rows require a visible, API-supported bare `gpt-*` slug, display name and sane reasoning-level array; built-in, retired, reserve, malformed, oversized and non-scalar Unicode rows are rejected. Existing discoveries and configured natives remain eligible for refresh, so an already-supported slug does not freeze its metadata or keep borrowing a template.

The store keeps version-1 `discovered-native-models.json` under the resolved OpenCodex home using the private atomic writer (0600 on POSIX). It merges by slug with first/last observation times and client version, expires entries unseen for 14 days, and bounds rows to 32, each to 256 KiB (a live row carries its instructions twice; GPT-6.1 Sol's was 87 KB), plus a file-size bound. Each record re-reads the file and merges onto it, so another process's discovery survives (the replace is atomic, not locked), and an unchanged row renews its last-seen time on disk at most hourly so request-time roster fetches rarely write. The discovery ETag is sent only within 24 hours of the full fetch that earned it, because a 304 cannot renew retention. Missing/corrupt files read as empty; persistence failures never fail entitlement. Config activation loads the file through derived registries; observations register immediately. A process-local monotonic generation changes for metadata or membership changes, independently of timestamp refreshes.

The entitlement roster asks under the installed client version, and upstream's rollout gate can hide a new model from it regardless of the row's `minimal_client_version` (GPT-6.1 Sol reported 0.153.0 but was served only from 0.159.0 while the installed Codex was 0.158). So each scheduler tick also runs `discoverCodexNativeRoster` in `src/codex/model-entitlements.ts`, which asks as `CODEX_ROSTER_DISCOVERY_CLIENT_VERSION` with `If-None-Match`, feeds only the discovery store, and never writes or satisfies the entitlement cache. Non-sibling hubs without a managed local client run only this bounded discovery step with `poolOnly: true`: stored selectable Pool accounts are eligible, the implicit native-main login and its lifecycle lease are excluded, and no local runtime probe runs. Local catalog convergence remains opt-in via explicit `enabled: true`. Registry publication immediately exposes discoveries to server catalog readers; persistence stays under the OpenCodex home. Explicit background disable and zero cadence still suppress discovery.

The import-free registry unions configured and discovered membership in place; removing either retains the other. Discoveries join the self-described set, use their own label and exact reasoning ladder, and derive context from their row with `NATIVE_GPT6_CONTEXT` for omitted values. Real metadata outranks a configured template; later built-in registration makes old discoveries inert. They are ungated under the flagship owner policy, without granting account entitlement or roster-absence routing preference. Exact upstream unsupported-model refusals can still order automatic routing under the [account denial policy](providers/openai-accounts.md#model-and-wire-identity). Shared capability projection omits access programs and availability prompts, which remain scoped entitlement evidence. The next catalog merge replaces a discovered row with its latest metadata. Covered by tests/codex-integration/discovered-native-models.test.ts.

Retirement is a catalog/evidence policy, not a universal request denylist. Manually supplied model ids still follow generic routing. User-selected config and historical usage remain stored.

Account-gated native ids use authenticated ChatGPT `/models` rosters cached per credential generation with a bounded timeout. A failed stored-main token refresh leaves only that account unconfirmed. Caller cancellation still aborts the lookup.
Bare gated rows and Pool selection require a confirmed eligible account. Selector-qualified rows require their mapped account. Failed discovery grants neither.
Both disk writers and Codex-shaped HTTP discovery use the exact account's built-in model flags and context windows, with shipped fallbacks for missing or invalid fields. Confirmed defaults are not reduced to shipped opt-in ceilings. Those ceilings constrain only user-requested increases. Model and provider limits, caps and lower compaction budgets still apply. When the incoming and final effective windows match, both writers preserve lower native thresholds across intermediate pins and [recalculate recorded per-model reductions](catalog-vendor-context.md#native-maximum-windows). A changed window drops the retained budget. Duplicate native slugs use the first row's window and budget, matching final slug deduplication.
The roster's per-model `available_access_programs` is projected separately: bare native rows use only confirmed main-account
metadata, and selector-qualified rows use only their mapped account. An object requires a valid `cyber` string array; malformed values under other program keys are omitted without losing that grant. Explicit `null` stays null; omission stays omitted.
Failed discovery removes stale access-program metadata. Credential replacement does not clear the discovery file, so an unconfirmed bare row keeps that file's programs until a confirmed roster lists the slug or the record expires. The fallback changes presentation only, not routing grants.
When the installed-client roster does not list a discovered native, the bare row keeps its discovery access programs: `cyber` must be a string array, other program arrays contain only strings, and `daybreak_availability` accepts only `available`, `enrollment_required`, `unavailable_for_model`, or `default`. Other values are omitted. A confirmed roster wins even when it supplies null or omits the field; its normalization currently drops non-array values. Account-qualified rows do not use discovery as a fallback.
The roster's `availability_nux.message` is trimmed, capped at 2,000 UTF-16 units without leaving a lone surrogate, and projected only onto bare native rows from a confirmed main-account roster that lists the slug. Missing or unconfirmed main metadata writes `null` to clear stale prompts; account-qualified, combo, and native alias rows carry no availability prompt. Pool-account prompts never reach the bare row.

`client_version` arrives on the inbound request and is part of that cache identity, so
`src/codex/model-entitlements.ts` bounds the work as well as the state: stored versions per account, concurrent
roster flights per account, and distinct caller-selected versions admitted per account in one roster
window. Repeating a version already charged still retries on the failure TTL, and the locally
selected runtime version is never charged, so a legitimate refresh survives. Over the bound the
answer is unconfirmed, which hides the gated row rather than confirming a denial. Flight capacity
is checked before charging a distinct version, so a capacity refusal consumes no miss allowance.

The app-server's model list comes from this shared catalog, not from patching the App. Codex Desktop
may still apply its remote native-only allowlist after `model/list`; an explicitly configured combo
`nativeAlias` is the bounded compatibility path. It replaces one supported bare native row with a
routed, labeled row, routes the bare id before canonical OpenAI, and keeps account-qualified native
selectors genuine. Missing target discovery capabilities inherit the replaced native row's metadata,
while explicit target limits remain authoritative. Because the affected renderer ignores `visibility: "hide"`, the presence of any
native alias also omits disabled bare native rows from the effective catalog. Dashboard rows remain
derived from the static native set, and sync retains bundled/pristine native recovery sources so a
later re-enable or alias removal restores native metadata.

Without such an alias, a disabled bare native keeps a `visibility: "hide"` row, and that retention
has an operator-visible consequence. `visibleNativeSlugs` in `src/codex/catalog/metadata.ts` drops
the slug from `/v1/models` and the dashboard while `applyNativeVisibility` keeps the catalog row, so
a renderer that ignores `visibility` can still offer a model every other surface calls disabled.
Selecting it is not refused: `disabledModels` is a catalog control, and `src/router.ts` never
consults it, so the turn resolves by the ordinary routing rules instead of failing as disabled.
Retention is the deliberate trade — it preserves real upstream metadata for a later re-enable
rather than synthesizing a guess — and a `nativeAlias` combo is the lever that omits the row
outright.

Nothing in the catalog validates Codex's own root `model` pin against this exposed set;
`readConfiguredDefaultModel` in `src/codex/catalog/parsing.ts` reads the pin, and `ocx doctor`
reports it (see [Runtime](runtime.md)).

Provider live-model lists use a configured TTL (`src/codex/model-cache.ts`). Adding, deleting, or editing a provider's shape clears the cache. A change of resolved discovery profile or invalid-row policy revokes the old generation before discovery starts, including its rows, failure cooldown and permission to publish in-flight results. Disabled-only edits exclude that provider from gathering.
Manual discovery expires freshness and keeps the last good rows for authority-checked fallback. While the provider already has discovery in flight, the manual route returns HTTP 409 (`discovery_in_progress`) without sending another request. During failure cooldown for the resolved current authority it returns the recorded failure without retrying; a cooldown recorded for another credential, account or origin does not suppress manual refresh. When a Kimi Coding row's current authority cannot be resolved (for example an expired or reauth-required account), the manual gate skips the cooldown check so the gather can attempt credential refresh.
Full gathers share work only while every provider's cache generation captured at admission remains current. Restoring an earlier profile cannot rejoin a revoked gather, even when another gather has already cached fresh rows. Refreshing and observed gathers stay separate, and Vertex joins require the same credential generation. A monotonic publication generation orders successes and failures. A newer failure preserves its status, cooldown, and last good roster when an older success finishes. The read caller can receive its own rows. Convergence revalidates the provider publication revisions under the catalog write lock before writing any target.
Only full gathers derive combos. They publish omissions while all provider revisions are current. Catalog refresh invalidates Codex's separate `models_cache.json`.
Account-scoped discovery transports remain bound to the credential snapshot that supplied the
token. Devin discovery uses the allowlisted tenant API base URL from that same snapshot rather
than pairing a durable account key with the provider registry's default host. The same holds for
the provider connection test and for refreshing catalog gathers of every OAuth row: the token and
its origin come from one snapshot, so a Copilot account switch or a refresh that moves the
account's API host cannot pair one account's token with another origin, and a key row never
borrows a stored OAuth account's origin. GitHub Copilot credentials keep their recorded `github.com` or `<tenant>.ghe.com` host and resolve an allowlisted origin from it; an enterprise credential defaults to `copilot-api.<tenant>.ghe.com` rather than the public host. Copilot account permission evidence projects effective Auto-only visibility without deleting manual selections; see the [Copilot Auto contract](providers-and-adapters.md#github-copilot-auto-selection). Auto rows and live named rows apply captured provider capability hints and the context cap. Manual-capable rosters retain explicit configured and combo-target selectors through the shared retention contract; Auto-only rosters keep only Auto even when named selectors remain saved; ordinary selected-model allowlists, pending/disabled state and new-model policy remain authoritative for that row. When the snapshot carries no API host (a legacy credential), the destination comes only from static configuration validated against the vendor allowlist, or the vendor default, and never from the live credential store. If the stored
destination is invalid, registered Devin discovery and routing use the registry's fixed base URL
instead of a stale configured override. For Devin, the irreversible roster fingerprint covers
both credential and validated destination, so switching either observes neither fresh nor stale
data recorded under the previous pair.
Entitlement-sensitive rosters (Qoder, Devin, Cursor, CodeBuddy, Kimi Coding) additionally bind their cache entry to an
irreversible credential fingerprint: a credential switch observes neither the fresh nor the stale roster recorded under the previous credential, and a failed discovery's cooldown neither supplies the previous credential's stale roster nor suppresses the next credential's first discovery. For `kimi`, `kimi-responses` and `kimi-code`, that fingerprint also covers the request origin and, for OAuth rows, the account identity and credential generation; `/models` `limit.context` is not treated as a per-account entitlement, so these presets keep their shared registry model maxima (1,048,576 for K3.1 Pro and 262,144 for standard K3).
Qoder discovery runs once per credential and cache generation with a 30 s CLI bound, shared by the gather and the dashboard connection test, so a cache invalidation revokes a run in flight or just finished; the test stops waiting after 8 s and reports the provider as still discovering, and a late success still in the current generation drops in-flight aggregate gathers (one started before it may hold the old roster) and re-syncs the catalog through management convergence, retrying a busy or stale disposition; until a gather stores that run, it outranks a fresh cached roster and the failure cooldown, and the cached roster stays as the fallback if it is never stored (#8115).
Selector decoding uses the same authority boundary through `getRoutingCached`: it resolves a
credential only for a scoped entry, reads OAuth through the passive store observer, and rejects
unavailable or changed authority. Successful API-key selection commits clear the cache and revoke
in-flight publication; unrelated unscoped rows require no credential lookup.

A Devin live row spreads its measured `inputModalities` before
`catalogHintsFromProviderConfig`, so exact `modelCapabilities` declarations, the legacy
`modelInputModalities` record and the vision-sidecar rewrite keep precedence and the live
value survives only when none of them applies. Devin live rows collapse by catalog family (so `swe-1-6-fast` stays its own row), read their ladder from the family effort axis (including `minimal`), and carry the effective enabled default member's effort as `defaultReasoningEffort` when the family marks a default; `swe-1-6` is marked text-only because it drops images without an error.

For `liveModels: false`, a static provider publishes the ordered union of `models` and `retainModels`. When `models` is absent or empty, its configured `defaultModel` seeds that
union before retained ids; a nonempty explicit list does not import a different default. The existing `opencode-go` preset retains name-based registry ownership: saved custom URLs are pinned to its canonical endpoint at routing, and omitted/empty models inherit its default unless explicitly overridden (tests/codex-integration/catalog-opencode-go-static.test.ts).
Kiro keeps this static union as its floor and merges cached account model IDs and input limits; gathering neither refreshes tokens nor calls management, and runtime `/models` discovery remains disabled.
Without any default or configured/retained ids, the static result stays empty. The existing
forward-auth native path remains separate. Static gathering does not refresh OAuth or call
the provider's model endpoint, and normal selection and visibility filters still apply.

The provider workspace uses the existing `/api/models` projection for displayed rows,
model identity and inventory counts. Counts cover distinct non-disabled selectors within
each provider, before search or the render cap; they are not selected-model or live-discovery
counts. The full available list and discovery provenance remain separate inputs.

Deleting a custom definition uses its stable record id and does not also hide the underlying
model. Native or discovered metadata can therefore reappear without changing the inventory
count. Hide uses the represented row's native/routed identity and changes visibility only.
The Models page can restore existing hidden rows; adding a definition does not implicitly
clear a previous hide or provider allowlist. Actions wait for current row and custom-ownership
observations, and mutations reconcile those observations instead of retaining browser-only
removal markers. These presentation operations do not grant routing or account entitlement.

### Windows request-path catalog-state discovery

> Decision record: [ADR-0021](decisions/ADR-0021-shared-catalog.md)

## Startup readiness

When the desktop app is explicitly restarted to reload synchronized state, [process membership](runtime.md#codex-desktop-process-membership) is determined from its installation path; catalog model selectors do not identify restart targets.

Each `startServer` invocation owns a private, one-shot readiness gate created before the listener
binds. `handleStart` supplies its gate and transitions it only after the shared catalog sync and
best-effort Claude Code roster reconciliation have both settled. The catalog sync remains the
authority for ready versus failed; a roster warning does not make an otherwise healthy proxy fail.
Calls without a supplied gate receive a fresh private gate that intentionally remains pending.
`ok: true` becomes ready; `null`, a throw, or `ok !== true` becomes failed. State is isolated per
server instance.

A nonempty catalog-sync `warning` does not become failed. `ok` is the sync's verdict on the
essential work (write admission and config injection); `warning` names a degradation of artifacts
in the local Codex home that the sync deliberately continued past — no catalog source, omitted
combos, a conversation-history relabel left to Codex's own writer, or a caught catalog-refresh
exception after which injection still runs. None of those stops the process from serving HTTP or
routing to a provider. Treating them as terminal is what #5181 reported: a single-replica
Kubernetes deployment lost its only Service endpoint while every non-Codex route stayed healthy.
This is the same boundary the Claude roster reconciliation already has, applied to the catalog sync.

Exact unauthenticated `GET /readyz` returns sanitized identity fields plus pending, ready, or failed:
`200` for ready, or `503` with `Retry-After: 1` for pending and terminal failed. The full CLI syntax
is `ocx ready [--json] [--wait [--timeout <seconds>]]`. The probe validates the service, version,
uptime, PID, port, status, and HTTP/status pairing. The default is one probe. With `--wait`, it
applies one absolute deadline (45 seconds by default) across discovery, readiness probes, polling,
and sleeps, but exits immediately on terminal failed. `--timeout <seconds>` requires `--wait` and
accepts positive integer seconds from 1–300. CLI `--json` emits
`{ready, status, pid, port}`, with status in `ready|pending|failed|unreachable`. Exit 0 means ready;
exit 1 covers not-ready, pending, failed, timeout, and unreachable; exit 64 means invalid arguments.
On terminal failure, the CLI directs the operator to check startup output, fix the cause and restart the proxy.
Older proxies without `/readyz` fail closed as unreachable. `/healthz` remains the separate liveness contract.

## Entry shape
After capability filtering, convergence, retained sync and the live model list call `applyAutoSpeed` in `src/codex/catalog/auto-speed.ts`. Removing the overlay preserves a source-provided Auto choice and restores a named default only if the current row still offers it. An absent default and an explicit null remain distinct.

Client exports consume effective model metadata without rewriting custom-model editor overrides. `src/server/management/model-row-export-metadata.ts` resolves inheritance from the gathered catalog and registry-enriched configuration; the [export contract](clients/integrations.md#owned-catalog-convergence) separates declared defaults from picker preferences and preserves cleared effort ladders.

Routed entries keep Codex-required reasoning levels, shell type, API support flags, base instructions,
modalities, auto-compact fields and strict parser booleans. Display names prefer the exact `modelDisplayNames`
override, then trusted catalog metadata such as a configured qualified alias, then the canonical `provider/model` slug.
This overlay never changes route identity or the upstream wire model, and its catalog fingerprint makes
a label edit refresh Codex output. Operator defaults for the routed instruction and verbosity fields follow the [routed catalog row defaults contract](catalog-routed-defaults.md).

Raw `/v1/models` rows advertise positive safe capacity values in both Cursor's nested
`capabilities` object and top-level discovery fields used by other clients. A model with a larger
opt-in context tier uses that effective long window in both shapes; invalid values are omitted. For `github-copilot`, `modelContextTiers` raises a selected long-context window only when an exact `modelContextWindows` value supplies per-model evidence; that value wins before the provider cap, while unknown models retain observed metadata. The gather fingerprint includes the map. `src/server/index/model-alias-id.ts` applies opt-in `preferModelAliasIds` to `/v1/models` only: short aliases are promoted only when a read-only route preview identifies the same upstream by `model-alias`; ambiguous or shadowed aliases and aliases with unparseable synthetic Fast siblings retain qualified IDs; Cursor Fast remaps also keep their advertised identity. Promoted rows keep their original ID in `native_id` and retain `alias_of`. Codex catalog gathering is unchanged. `src/cli/doctor.ts` includes retained `native_id` values in model-exposure checks. Account-qualified OpenAI rows (`<selector>/<model>`) carry no `native_id`, since route-intent, Claude Desktop and DSH projections route a row by that field and would collapse every selector onto the native model. They carry `policy_id` (`openai/<model>`), the destination key scopes and budgets match, which only the dashboard key-policy pickers read. Their effort rows inherit it.

Supported bare native GPT rows also consume `providers.openai.modelDisplayNames`. Retained sync
and convergence pass the same map to the observed-state merge. After native normalization and
ordering, the merge applies the exact nonblank trimmed label and saves
`opencodex_native_display_name: { slug, original, applied }` in the local catalog only. The next
merge detaches its inputs, removes that marker, and restores `original` only if the native slug
still matches and the current name equals `applied`. Removing or blanking the override therefore
restores the owned name before normal native metadata upgrades. Divergent external names remain
subject to those upgrades: Astra still replaces non-pinned names with its pinned native name.
Template-derived rows discard the marker. The overlay leaves model IDs, metadata (including
capabilities), ordering, routed combo aliases, custom rows and account-qualified rows unchanged;
it does not relabel `/v1/models` or virtual `*-pro` rows. `src/server/management/model-rows.ts` also applies exact nonblank native overrides to bare rows with operator provenance. Client exports preserve these labels and their existing suffix rules. Absent or blank overrides keep previous fallbacks; account-qualified rows remain unchanged.

## Native passthrough

Astra has its own pinned native row: 272,000 default context, 872,000 opt-in ceiling,
low-through-ultra effort, low default, and native multi-agent effort `xhigh`. The native-alias
fallback passes configured limits to context, max input and compaction; [maximum windows](catalog-vendor-context.md#native-maximum-windows) remain separate. Unrelated routed
templates clear the native multi-agent effort; canonical Astra-forward custom rows retain it and
the pinned Fast speed description. Sync repairs only the exact old built-in Astra Fast description,
preserving custom descriptions and other stored row fields.

GPT-6 Sol and Luna (2026-09-22) and GPT-6.1 Sol (2026-09-29, `low` default effort) are self-described the same way, from their roster-pinned
rows: labels `GPT-6-Sol` / `GPT-6-Luna`, 272,000 default context and 872,000 opt-in ceiling,
except GPT-6.1 Sol's default context, raised to 500,000 by `NATIVE_GPT61_SOL_CONTEXT` (OpenAI, 2026-10-11; ceiling kept at 872,000),
`medium` default. Sol ships low-through-ultra; Luna stops at `max`, and no path may add `ultra` to
it: `nativeLadderIncludesUltra` answers from the self-described row (or an alias's source row), so
`ensureGpt56ReasoningLevels` restores `max` everywhere but adds `ultra` only where the pinned row
ships it. Both are ungated flagships. `gpt-6-astra-minor` is an account-gated capability alias of
Astra with its own presentation (`GPT-6-Astra-Minor`); it has no pinned row of its own and stays
hidden and request-refused until an authenticated roster lists it.

GPT-6.2 Sol and Astra are self-described, with 500,000 and 272,000 default context respectively and an 872,000 ceiling each. Both default to `low`, list `low` through `ultra` and carry Fast. GPT-6.1 Terra (2026-10-26) is self-described and ungated alongside GPT-5.6 Terra. Its verbatim pin names it `GPT-6.1 Terra`, with `low` default effort, low-through-ultra, multi-agent `v2`, 500,000 default context / 450,000 compaction and an 872,000 native ceiling/input limit (`NATIVE_GPT61_TERRA_CONTEXT`); explicit long-window opt-in compacts at 784,800. It offers Fast only, including with `ultraFastTier` enabled; default models and subagent rosters stay unchanged.

The API registry separately owns Astra's 1,050,000 context / 922,000 input / 128,000 output and
five API effort levels. Trusted discovery snapshots carry the output ceiling as well as input
and context, so reconstruction cannot drop it. User output limits may only lower that ceiling.
Pricing remains provider-scoped and API-referenced for every built-in dollar estimate, including
Codex-login routes. Both OpenAI identities use the same Astra/Sol API base and cache prices,
API Fast multipliers and published long-context bands; Fast stacks with long context for Astra,
GPT-5.6 and the Daybreak Blue selectors. No subscription-specific exception or credit multiplier
enters the estimate. Explicit user price overrides remain authoritative. See the public provider
reference for the dated source table.

Native bare OpenAI entries form the `openai` group. Pool/Direct controls account selection. The separate `openai-apikey/<model>` group
combines registry rows with models discovered on the canonical API. Known rows keep trusted limits and virtual rewrites. New rows keep their discovered metadata.
A failed fetch retains previously published rows. A successful empty listing clears live-only rows. The operator's model selections govern picker visibility.
API GPT-5.6 rows use 1,050,000 context / 922,000 max input. The `*-pro` virtual rows send `reasoning.mode: "pro"` on the base model and keep their public slug.
Routed non-OpenAI models require explicit opt-in to inherit native-only service tier or WebSocket metadata. Detailed invariants live in [`openai-tiers.md`](providers/openai-tiers.md).

Native passthrough entries depend on the enabled provider set. With at least one enabled provider,
they appear only while an enabled canonical OpenAI forward provider exists — disabling every such
provider removes the native rows rather than leaving entries that resolve to no credential. With no
enabled provider at all, the native rows remain as bootstrap so a fresh install still has something
to route.

## Accounts, namespaces, and pool rotation

Pool mode routes across main plus added Codex credentials. Key rules:

- **A namespace is a public selector mapped to an internal target.** Generated selectors are how a
  caller names an account — the main login's selector is `main` (collision-suffixed if taken),
  which maps to the config-only sentinel `@main`; the sentinel deliberately sits outside the
  pool-account id grammar. Selector initialization requires an explicit opt-in and fills only an
  absent or empty map; a non-empty user map keeps its object identity and insertion order. Generated
  selectors avoid provider, combo, routing-policy, and slash-qualified routing-profile namespaces.
  Collision checks normalize provider and reserved namespace keys, while account and
  routing-profile selector prefixes are exact-case (`src/codex/account-namespaces.ts`,
  `src/codex/account-namespace-match.ts`, `src/routing/profile-namespace.ts`).
- **Selector labels carry no account-role semantics.** When at least one selector is advertisable,
  the Codex catalog clones each supported native row per selector and hides the bare picker rows;
  bare ids remain routable and stay in raw `/v1/models` unless explicitly disabled. Missing stored
  account targets are not advertised, and private account ids never become catalog labels.
  `codexAccountPickerEnabled: false` hides generated rows without deleting exact routing bindings;
  an omitted flag preserves the established behavior of a nonempty hand-written selector map.
- **An omitted Luna Reserve row explains itself once.** The Reserve projection is
  account-qualified (`<selector>/gpt-reserve`), so it cannot be written without a selector that
  targets the main Codex account, and a fresh authless install has an empty selector map. Because
  an omission has no row to carry a reason, catalog sync emits one warn-once line naming the
  cause — absent canonical OpenAI provider, explicitly disabled picker, empty selector map, or a
  map with no main-account target — and the action that restores it
  (`src/codex/catalog/reserve-warn.ts`). It is scoped to an install where the Reserve capability
  is effective (`isEffectiveCodexReserve`), so an install that never opted in is never told about
  a Reserve row it did not ask for. An install that enables Reserve where it cannot take effect is
  a different silence and is not repeated here.
- **Rotation is sticky.** A conversation stays on its selected account while that account is
  usable; failure moves it, success does not (`src/oauth/pool-kernel.ts`).
- **A transient hold is probed half-open, never opened all at once.** While a bound account is
  held for a 5xx streak, one in-flight probe may test it and every other request keeps the
  remembered detour; the lease carries a deadline and a generation so a late answer from a
  probe that already lost cannot overwrite a newer binding or failure state. When every
  candidate is held the caller gets a typed withheld outcome, not a send. Recovery dispatches
  (retries and probes, never a new request's initial send) sit under a pool-wide ratio ceiling
  measured over a sliding window (`src/routing/probe-lease.ts`).

  Where that reaches production, because a primitive nobody calls bounds nothing: the two
  transient-hold branches of `resolveCodexAccountForThreadDetailed`
  (`src/codex/routing.ts`) ask `resolveHeldAccountDispatch` what this request may do and
  return a `withheld` resolution instead of selecting the failing account;
  `resolveCodexAuthContext` (`src/codex/auth-context.ts`) turns that into
  `CodexRecoveryWithheldError` before any upstream I/O, so a refused request reaches the
  Responses client as a 503 (`server_is_overloaded`) carrying the limiter's own change point
  in `Retry-After`; real quota cooldowns remain 429. `src/server/responses/codex-auth-error.ts`
  owns that distinction. A granted probe travels on the auth context and is settled by `recordCodexUpstreamOutcome` under the credential
  generation the binding held, and is handed back by `releaseCodexAuthContextProbeLease` on
  every path that never sends. The pool window observes demand at the initial passthrough send
  and gates the alternate-account replay through `classifyPoolRecoveryDispatch`, which lives
  with the window itself rather than in the transport: `src/server/responses/provider-fetch.ts`
  owns no routing policy and tests/responses/responses-fetch-helpers-boundary.test.ts pins
  its runtime imports to three transport modules. Same-account transient retries remain bounded
  by the per-request send budget alone: refusing inside the retry helper's thunk would surface a
  pool refusal as a 502 transport failure and record a transient outcome against an account
  that was never asked, which is worse than the gap.

  This hold and the quota-cooldown probe (`src/codex/routing/probe-lease.ts`) are different
  domains one directory apart. They cannot both describe an account at once, because
  `isTransientOnlyAffinityBlock` refuses to recognise a transient hold on an account carrying
  quota health -- which is why no request ever pays two recovery permits for one send.
- **The credential store is generation-guarded.** A refresh persists only if the generation it started
  from still holds, so a newer login with its own token is never overwritten. A newer login of the same account
  that brought the used refresh token back gets the token that followed (`src/codex/account-store.ts`). A busy store does
  not end a refresh: the new token waits in its record, as the
  [credential refresh protocol](providers/credential-refresh.md) states.
- **Authentication identity, quota domain, and cache domain are tracked separately**
  (`src/routing/identity-domains.ts`). `classifyCredential` returns all three with provenance:
  `pool.credentialGroups` supplies operator-declared quota domains, a small built-in table
  supplies the provider-documented cases (OpenAI limits per organization and project and caches
  per organization and region, Anthropic cache per workspace, Azure per deployment), and every
  other answer is `unknown`. `unknown` is a first-class relation result, never silently read as
  shared or as distinct: `assessQuotaRotation` reports `same-domain` so a quota refusal is not
  answered by rotating inside the limit that refused, `countQuotaCapacity` counts one known
  domain once and reports unknown-domain credentials separately, and
  `canPortConversationState` keeps conversational-state portability a separate question from
  cache compatibility by refusing any request that carries `previous_response_id`, a
  provider-side conversation id, uploaded file ids, or encrypted reasoning. The classifier is groundwork that no routing boundary calls yet: it lands with its tests
  so the consuming layers can be reviewed one at a time. Until one of them wires it, declaring
  `pool.credentialGroups` changes no routing decision, and the rules above state the contract
  those consumers must honour rather than behaviour an operator can rely on today.
- **Proven separation and proven sharing are separate facts** (`src/routing/identity-domains.ts`).
  Every domain carries `evidence` alongside its provenance: a rule that documents only that two
  credentials are in different domains never lets an equal key mean "shared". OpenAI's cache rule
  is the case that forces it — caches are documented as not shared across organizations or
  regional processing boundaries, while no documentation states that two keys inside one
  organization do share a cache, so a different org or region relates `distinct` and the same org
  and region relates `unknown`. The absent promise is what withholds `shared` there, not a
  documented denial. OpenAI quota, Anthropic workspace cache, and Azure deployment domains carry
  the sharing half as well and still relate `shared`.
- **A declared credential group cannot mean two things** (`src/routing/identity-domains.ts`,
  `src/config.ts`). `credentialGroupIssues` is the one definition of a valid grouping: unique
  group ids, a non-empty member list, and each credential in at most one group, with members
  written `"<provider>:<credential-id>"` because ids are provider-scoped in the auth store. The
  config write path rejects a declaration that breaks any of those and the load path drops the
  list with a warning, keeping `pool.kernel` and `pool.cacheAffinity`. Validation diagnostics
  identify group and member positions without reproducing operator-supplied identifiers;
  `classifyCredential`
  reports an ambiguous claim on `declaredGroupConflict` and falls back to the documented or
  unknown answer rather than taking the first matching group.

Warmup issues a bounded request with a fallback model so a cold account reports usability before a
real turn depends on it (`src/codex/warmup.ts`).

## Routed tool discovery and hosted search

All routed rows pair `supports_search_tool: true` with `tool_mode: "code_mode_only"`; together they enable Codex deferred tool discovery, independently of hosted web search. In code mode, deferred MCP tools are callable through exec's
`tools` global / `ALL_TOOLS` without `tool_search` (upstream codex-rs suite; live canary 2026-08-13: routed kimi/k3
executed `tools.mcp__node_repl__js`, devlog `260813_tool_catalog_deferral/010+020`). Stamping `false` forces MCP
declarations into `exec.description`, a measured 2.7x turn-1 payload increase (96,699 → 258,929 chars); for Cursor
this can exceed the 120,000-byte `McpTools` ceiling and drop `exec` and `wait` (#1830). Hosted search is separate:
non-Cursor routes keep `web_search_tool_type: "text_and_image"`; Cursor omits it because runTurn bypasses the sidecar. A captured exact-model `responsesWebSearchContentTypes: false` changes the hosted-search declaration to `"text"` for native Responses catalog rows, in both template-backed and template-less generation. It leaves `supports_search_tool` enabled and does not alter sidecar routes; `src/codex/catalog/model-hints.ts` supplies this hint. Before applying current policy, `applyProviderConfigHints` removes a cached `webSearchToolType`, so removing the restriction, setting it to `true`, or switching to a sidecar clears the old `"text"` hint. Trusted OpenAI API rows restore the search hint from the captured policy. A combo advertises text-only search if any eligible member requires it, including a custom model with its own context window.

Canonical Codex identities or turn metadata activate a diagnostic, never a refusal: `src/server/responses/codex-tool-catalog.ts` warns at 64 eager MCP definitions,
logging only count and threshold. It counts top-level `tools`, client-sent Responses Lite `additional_tools`, and rendered Code Mode `exec` sections.
The count runs after `expandPreviousResponseInput`, excluding proxy-restored history, deferred definitions, and compaction `input`; a client's own catalog resend counts.
A shared budget allows 4,096 input/catalog entries (including rendered names) and 1,048,576 UTF-16 code units across canonical names and Code Mode descriptions.
Costs are reserved before scans, replay copies, namespace expansion, Set insertion, and parsing; duplicates consume budget. Exhaustion skips the warning and its dedup entry.
Requests stay unchanged. Warnings dedup per session in a bounded LRU, or per anonymous logical request. Test: tests/responses/codex-eager-tool-catalog.test.ts.

> Decision record: [ADR-0022](decisions/ADR-0022-routed-tool-discovery-and-hosted-search.md)

The shared Responses path follows the [bounded multipart recovery contract](subagents.md#multipart-encrypted-task-recovery); credential admission and retry policy remain unchanged.

## Ultra reasoning level

Catalog rows retain independent reasoning facts from [per-model declarations](config.md#explicit-per-model-capability-declarations) and discovered optional snake-case capability flags. `src/codex/catalog/model-hints.ts` reapplies config over original discovered reasoning metadata rather than a previous projection; removing an override restores that source at the catalog clone sites that explicitly propagate it. Absent axes remain unknown and explicit false survives publication.

`src/codex/catalog/effort.ts` uses the [client export projection](clients/integrations.md#model-output-limits) at Codex's effort-enum boundary: toggle-only models receive `none/high` off/on choices and a declared thinking default, without recording those choices as model strengths. Explicit toggle-axis declarations or negative reasoning/effort declarations constrain this projection and suppress synthetic top tiers. Positive strength support inferred from a legacy ladder alone retains its previous synthesis.

Legacy catalog ladders advertise ultra regardless of the `multi_agent_v2` toggle, which controls only the multi-agent collab surface. `nativeEffortClamp` wire-clamps ultra/max to each model's real top rung (e.g. gpt-5.5 ultra → xhigh on the wire). Discovered and configured natives answer from their own row. An id with no row keeps `max` when its version is GPT-5.6 or later, and stops at `xhigh` otherwise. `ultra` itself is never a native ChatGPT-backend wire value: that backend accepts `none` through `max`, so the clamp folds it to `max` even on rows whose pinned ladder lists it (`gpt-6-astra`, `gpt-6.1-sol`, `gpt-6.1-terra`). `src/server/responses/core-normalize.ts` also applies the clamp to the raw passthrough body, which the parser's options-only fold does not reach (#7590; tests/responses/responses-native-ultra-effort-wire.test.ts). The routed native Chat passthrough does the same for a caller's raw `ultra`: `nativeChatUltraWireEffort` in `src/adapters/openai-chat/reasoning-wire.ts` keeps `ultra` only when the model's declared ladder lists it. Otherwise it resolves `max` through `mapReasoningEffort` like the translated path: an operator alias for `max` wins before the ladder clamp (so a `max` → `ultra` alias still sends `ultra`, and `__omit__` drops the field), then the clamp picks the highest declared rung at or below `max`. On a thinking-toggle wire it skips the alias map and clamps `max` to the ladder directly, because that map holds thinking discriminators that `applyExplicitChatReasoningWirePolicy` resolves (#8254; tests/providers/mistral-reasoning-efforts.test.ts). For canonical OpenAI forwarding, other unsupported efforts map to the nearest published rung at or below the request, or the lowest rung when below the model minimum (`gpt-6.1-sol` and `gpt-6.1-terra` `none` → `low`), after final model selection, including combo failover.

For routed models retaining legacy ladder synthesis, `modelSuppressSyntheticMax` is a catalog-only per-model setting. A true value
prevents `src/codex/catalog/effort.ts` from adding a missing synthetic `max` and prevents
`src/codex/catalog/build-entries.ts` from repairing that missing rung during observed-state merge.
It never removes a provider-declared `max`, and `ultra` remains advertised. If the configured default
names a suppressed missing `max`, the catalog selects the highest real rung below it. A degraded sync
also preserves any `max` already recorded on disk: without persisted provenance OpenCodex cannot
distinguish an older synthetic rung from a real provider rung, so only a later healthy provider rebuild
can remove the former. Codex uses this same membership for the picker and explicit `spawn_agent`
effort validation; an explicit `max` spawn can therefore fail client-side before proxy wire clamping,
while retained `ultra` remains the supported harness path.

`effortCap` and `subagentEffortCap` are hard ceilings applied on the V2 path (`src/server/effort-policy.ts`): they lower or preserve the requested effort rather than rejecting the request, and they never raise it. A provider Persistent grant above `effortCap` is the exception. See [its cap rule](catalog-effort-clamp.md).

Combo dispatch reads the final target ladder through the same `supportedLadderFor` authority. An explicit empty ladder means that target receives no effort control; an unknown ladder receives no parent effort controls only when the combo opts into `reasoningEffortMode: "adaptive"`. Known non-empty ladders continue through the existing per-target resolution. Independent `reasoning.enabled` survives this strength-only stripping. A combo with `capabilityPolicy: "union"` and `reasoningEffortMode: "adaptive"` advertises the rank-ordered union of its non-empty target ladders (`src/combos/capability-policy.ts`), so dispatch maps a caller effort the selected target's known ladder lacks to its highest rung at or below the request, or to its lowest rung when the request is below the ladder (`clampComboCallerEffort` in `src/combos/request-capability.ts`). tests/codex-integration/combo-capability-policy.test.ts and tests/codex-integration/combo-request-capability.test.ts cover both halves. A [JEV Combo](providers/jev-decision.md) in `decide` mode publishes an empty effort ladder with no default effort in its Codex catalog row. In `client` mode, the row uses the ordinary Combo ladder.

The `ocx effort` CLI accepts only the same canonical cap ladder before live probing or persistence.
Its status output preserves unsupported legacy cap values and reports that those fields are ignored;
the read does not normalize or migrate them, and an ignored subagent field does not disable a valid
main cap. Injection-effort input remains a separate contract.

Operator-owned `pinnedReasoningEffort`, `modelPinnedReasoningEfforts`, and root
`modelPinnedEfforts` resolve before applicable effort caps at the final destination.
Provider model pins precede provider-wide pins, then global selector/destination pins.
A pin can raise the effective caller effort. The later cap can still lower or omit it. Native-protocol Persistent requests bypass pins and non-empty effort caps on supported models. Unsupported destinations resolve them to a standard rung subject to the cap. An empty ladder strips effort. Routed native support requires a per-model Persistent declaration and matching native metadata.
[Proxy-managed Persistent](catalog-effort-clamp.md#proxy-managed-persistent-turns) requires a separate provider/model grant. A conflicting pin or cap blocks the chosen effort.
On legacy effort paths, `none` means explicit-effort omission (provider default), not guaranteed reasoning disablement. For a declared thinking toggle, the client compatibility decoder resolves `none` to thinking off before strength policy; an independent `thinkingEnabled` boolean takes precedence. Effort caps do not clear that switch, and a destination change restores the original thinking choice alongside effort before normalization.
Compaction maintenance is exempt. Pins are user overlays and do not alter registry seeds, model discovery or advertised ladders.
Native Chat applies qualifying caps even without a pin, and normalizes pinned values and values rewritten by a cap through provider wire
mapping. Without a pin or a cap rewrite, native caller values retain their original wire spelling, except a caller `ultra`,
which the passthrough folds as described under the `nativeChatUltraWireEffort` contract above; the V1 and compaction cap exemptions are preserved.

> Decision record: [ADR-0023](decisions/ADR-0023-ultra-reasoning-level.md)

> Decision record: [ADR-0024](decisions/ADR-0024-ultra-reasoning-level.md)

> Decision record: [ADR-0025](decisions/ADR-0025-ultra-reasoning-level.md)

> Decision record: [ADR-0026](decisions/ADR-0026-ultra-reasoning-level.md)

Codex display-cache expiry, retained blocking main-policy evidence, and reset history follow the
[quota cache contract](providers/openai-tiers.md#quota-cache-and-short-window-history).

Usage consumers preserve positive incomplete-history metadata as specified in [usage accounting](dashboard-and-usage.md#usage-accounting); readable totals are not represented as a complete ledger. Upstream API-key usage follows the [physical-attempt account attribution contract](dashboard-and-usage.md#upstream-key-account-attribution), independently of subscription quota observations.

Connected CLI usage follows the [client-scoped hub usage contract](dashboard-and-usage.md#usage-accounting); local management and account data remain separate.

Remote Workspace uses a separate, explicitly enabled server surface with structural WebSocket callbacks and awaited per-server cleanup; [its contract](remote-workspace.md) owns that integration.

Listener startup diagnostics follow [the runtime lifecycle contract](runtime.md#lifecycle); malformed optional listener blocks follow [config loading](config.md#config-surface).
Chat helper admission in `src/server/responses/core.ts` follows the
[deferred stored-main contract](providers/openai-tiers.md): only a needed Direct OpenAI helper
claims stored main, after terminal vision, routed vision and search exclusions.

Account-qualified catalog routes bypass automatic plan exclusions while retaining credential and entitlement checks; see [automatic pool plan exclusions](providers/openai-accounts.md#automatic-pool-plan-exclusions).

The management quota DTO keeps Combo editing aligned with scoped inference evidence;
see [Combo editor routing quota](dashboard-and-usage.md#combo-editor-routing-quota).

Optional Codex transport-hint suppression is scoped to canonical Responses client output;
its defaults and exclusions are owned by [Responses transport](transports/responses.md).

Provider `showThinkingSummary` is a Responses request default; it does not rewrite catalog summary defaults or client configuration. See [Google summaries](providers/google.md).

Paginated and migration-capable history follows the [authoritative writer contract](codex-home.md#paginated-history-writer-boundary); this document adds no independent writer guarantee.

Codex pool settings and their consumers follow the [reset-first ordering contract](providers/openai-accounts.md#reset-first-account-ordering), including independent-quota fallback, preserved affinity, strategy-specific threshold summaries, and shared short-observation freshness for switch warnings; policy-level pool unavailability counts distinct live accounts under [Codex pool health aggregation](fallback-policy.md#codex-pool-health-aggregation).

Claude replay carries [Go conversation affinity](data-planes/inbound-compat.md#claude-affinity-at-final-go-dispatch)
privately to final dispatch; preliminary route selection does not inject Go-only headers.
Private pool credential metadata follows the [quota-history publication identity contract](providers/openai-accounts.md#quota-history-publication-identity); credential-only and account DTO projections omit it.

Pool quota producers and account commands follow the [bounded raw-observation contract](providers/openai-accounts.md#bounded-pool-quota-observations), separate from the latest display snapshot and capacity estimates.

The account history response can include a [low-confidence effective capacity estimate](providers/openai-accounts.md#observed-effective-token-capacity); usage normalization retains local-answer provenance so local responses cannot supply samples.

Account quota surfaces use [safe probe diagnostics](transports/inventory.md#account-quota-failure-diagnostics) separately from quota validity, credential health and routing authority.

Live sideband admission and its bounded upstream handshake follow the [runtime contract](runtime.md#live-sideband-handshake); the ordinary Responses WebSocket exchange remains separate.

## Provider-scoped approval reviewer

`src/codex/catalog/auto-review.ts` resolves exact case-preserving provider/model reviewer selectors against the final catalog in both retained sync and `src/codex/convergence.ts`. Valid per-model selection wins over valid provider-wide selection, then an enabled and nonblank `autoReviewOverride` takes precedence over the root selector read from Codex config. An enabled but blank global block leaves that root fallback active. Native root stamps retain the observed original value and applied selector bound to their slug; removal restores the original only while the applied value is unchanged. The native provenance remains after restoration so an equal provider reviewer cannot trigger legacy reclassification on the next sync. Ambiguous legacy unmarked catalogs retain their existing heuristic cleanup. Provider stamps do not change routing or credentials.

The [explicit model-capability contract](config.md#explicit-per-model-capability-declarations) preserves operator declarations through provider storage and catalog capture; it does not infer upstream capability or change this surface's routing behavior.

Exact [model input declarations](config.md#explicit-per-model-capability-declarations) now feed text-only eligibility and catalog hints; existing image-description/omission handling consumes them before the main upstream send. Combo saves can create those declarations through the `PUT /api/combos` `visionSidecarTargets` request field, which commits the combo and its declarations in one transaction, skips members the sidecar already covers, and converges the catalog in the same save. `capabilityPolicy: "intersection"` publishes the common input modalities and minimum member `contextWindow`. `"union"` publishes the combined modalities and minimum member `contextWindow` by default (`contextWindowPolicy: "min"`, omitted when stored); opting into `contextWindowPolicy: "max"` with `capabilityPolicy: "union"` publishes the largest member `contextWindow`, the largest `maxInputTokens` among those largest-window member(s) bounded by that window, and `autoCompactTokenLimit` clamped from those largest-window member(s) via `clampAutoCompactTokenLimit`. Union omits video until dispatch verifies support on the resolved wire. Otherwise the input and auto-compaction limits use the minimum member limits, bounded by the published window and input ceiling. Both policies publish the minimum `maxOutputTokens` when every member declares a positive limit and omit it otherwise. `src/combos/request-capability.ts` then filters union combos per request after metered, model-scope, mandatory-tool and protocol eligibility checks. Audio requires declared support on a wire that can carry it and otherwise returns HTTP 400. For an image-bearing request a member proven text-only by `requiresVisionPreprocessing` stays eligible when the child planner can resolve a dispatchable vision plan for the turn. Context is filtered the same way: the request is parsed once and a member is skipped when `estimateInputTokens` exceeds its input ceiling, or when the strict combo admission (`checkComboTargetInputAdmission`) refuses a declared output allowance; the filter is stricter than the child, whose combo admission falls back to the loose 2.5x gate when no allowance is declared. Unknown windows and compaction turns are exempt from the context filter. When no member can hold the input, only the largest-window members stay eligible; `onUnservable: "degrade"` sends there with `comboContextDegraded`, which makes the child apply the loose direct-request admission, and logs a warn, while `"reject"` answers 400 before any send. Degradation uses an admitted image-capable member or a sidecar description when available. If no member that fits can serve the image, `onUnservable: "degrade"` permits the child to replace it with an omission marker and `core-combo.ts` logs a warning. `onUnservable: "reject"` answers 400 before any send in that case. A child admitted through the sidecar rechecks its plan and requires a caption for every image before dispatch. If a required description fails, the ladder tries its remaining admitted image-serving targets before applying the omission or refusal policy. Effort degrades separately, one ladder at a time: an unsupported caller rung maps to the highest supported rung at or below it, or the lowest supported rung when none is lower. `clampComboCallerEffort` logs the requested and sent rungs and runs on bridge and native Chat combo children. Selection filtering is strategy-independent because it rides the `eligible` predicate every `pickComboTarget` strategy honors; tests/codex-integration/combo-request-capability.test.ts pins failover and round-robin.

## Renamed destination reasoning metadata

`src/providers/derive.ts` fills missing reasoning tables for renamed providers accepted by the existing fixed-key destination matcher. Model entries are cloned and explicit user entries (including empty arrays) win, matched case-insensitively. Provider-wide effort defaults fill only when undefined; Command Code unknown models therefore keep the registry's empty picker policy unless overridden. Independent reasoning booleans merge per exact model and axis under the [capability declaration contract](config.md#explicit-per-model-capability-declarations). Identity, transport and unrelated capability axes are unchanged. The gathered row drives client exports; this metadata contract does not prove arbitrary gateway routing.

Shared response-log retention and native SSE inspection pacing follow the [bounded inspection contract](transports/byte-accounting.md#response-log-inspection); other subsystem behavior remains unchanged.

Native steering retains fixed phase deadlines and reconciled replay output; see the [steering stability contract](transports/streaming-health.md#steering-deadlines-and-replay-completeness).

Native steering generation overrides, explicit public-API eligibility and the consent-gated wire probe follow the [shared control contract](transports/streaming-health.md#steering-settings-public-api-and-diagnostic-probe); this owner does not change routing or execute diagnostic tools.

Dashboard Fast-row persistence and client refresh follow the [Fast selector rows setting contract](gui-and-management-api.md#fast-selector-rows-setting).

Compaction routing selects its configured model at Responses ingress under the
[compaction routing contract](transports/responses-failover.md#compaction-routing-overrides). Catalog selection remains conversation-owned.
Subagent account previews and live routing share the [priority failback](providers/openai-accounts.md#ongoing-priority-failback) decision; model eligibility and fixed catalog selectors retain their existing meaning.

## Reasoning metadata refresh

The sync result in `src/codex/sync.ts` preserves the catalog owner's optional refreshOutcome even when config injection reports applied; injection success alone does not prove catalog convergence. [Provider CLI receipts](cli-management.md#provider-live-operations-and-bounded-editor-input) keep that distinction. Startup and explicit catalog synchronization refresh the optional
`src/providers/reasoning-metadata.ts` effort snapshot for supported destinations before catalog
gathering. Each sync waits at most two seconds for a fresh or shared fetch, then continues with the existing snapshot; the fetch retains its own abort deadline. Routed effort reads in
`src/reasoning-effort.ts` use a snapshot immediately and request a best-effort background refresh
only when an existing snapshot answers with an expired ladder. Missing or corrupt snapshots do not fetch on the request path; catalog sync owns their bootstrap. Automatic account exhaustion and recovery use the [spendable Codex credit evidence contract](providers/openai-tiers.md#spendable-codex-credits), including independent freshness, upstream refusal, and reset-ticket separation.

Caller-owned Pool credentials obtain Ultra Fast evidence from their own authenticated roster via `src/codex/model-entitlements.ts`; discovery and eligibility never read the stored main credential or plan for that caller. The main allowlist applies, and stored main quota constrains the caller only when the observed credential identity matches. Coverage: tests/codex-integration/codex-ultrafast-hard-lock-interplay.test.ts.

Codex catalog projection (`src/codex/convergence.ts` and `src/codex/catalog/retained-sync.ts`) narrows globally visible routed models through `filterCodexCatalogVisibleModels` (`codexModelVisibility`), leaving global `filterCatalogVisibleModels`, native OpenAI rows, and other clients unchanged; see [per-client model visibility](clients/claude-desktop-model-visibility.md).
