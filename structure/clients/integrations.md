# Client Integrations

Shared parsing and streaming follow the [request-copy](../transports/byte-accounting.md#request-copy-accounting) and [stream-buffer accounting](../transports/byte-accounting.md#stream-buffer-accounting) contracts.

The client-integration subsystem writes one generated OpenCodex provider contribution into a third-party client's existing config without taking ownership of the rest of that file. Its core promise is reversibility: apply snapshots first, writes atomically, records exactly what it owns, and refuses refresh, disable, or restore when the current file cannot be classified safely. Qoder specifics live in [`clients/qoder.md`](qoder.md); T3 Code specifics live in [`clients/t3code.md`](t3code.md); GitHub Copilot CLI specifics live in [`clients/github-copilot.md`](github-copilot.md). Managed client targets are inspected without following a final symbolic link, and their atomic replacement addresses the named directory entry rather than resolving that link again at commit. Uninstall runs the same coordinated disable path for every strict ownership record before removing OpenCodex state, including the legacy Aside owner and every child profile store under `integrations/aside-profiles/<profileId>/`. `src/cli/uninstall-integrations.ts` validates all stores and registered Aside paths before mutation; `src/integrations/aside-profile-context.ts` supplies the guarded child stores. Entries the user already removed only [give up their ownership](integration-recovery.md#entries-the-user-removed). An unreadable record, conflict, or failed compensation aborts config removal and retains remaining recovery state. The same uninstall flow retires recorded [Antigravity and agy gateway connections](antigravity-gateway.md#stash-and-restore). Earlier successful disables are not rolled back; failed compensation can leave an intermediate client file. Inspect the reported client files and retained snapshots before retrying; preserved recovery state does not prove restoration completed. [Orca](orca.md) uses a separate launch preference.

> Decision record: [ADR-0107](../decisions/ADR-0107-uninstall-integration-recovery.md)

Shared response support has a separate [bounded ingestion contract](../transports/inventory.md#bounded-response-ingestion-and-orcarouter-login):
raw-byte callers own their byte and deadline budgets and inherit best-effort cancellation. The OrcaRouter login ceiling applies to its key exchange; client configuration files retain the
parsing and ownership rules below.

## Module Responsibilities

| Module | Responsibility |
| --- | --- |
| `src/clients/config-export.ts` | [OpenCode timeout export](../transports/timeouts.md#opencode-timeout-export). Pure per-client config builders and exact managed fragments; never writes files. Opt-in alias naming for Hermes and Command Code is owned by [export-model-names](export-model-names.md). The dependency-free `src/clients/client-ids.ts` roster defines the exhaustive `ExportClientId` union and `EXPORT_CLIENT_IDS`; CLI usage and its client count derive from it. `src/clients/client-path.ts` validates absolute selectors: Windows requires a drive letter or UNC share, refusing current-drive rooted paths. Qoder/Qoder CN/WorkBuddy share its tilde-aware resolver; DSH preserves raw whitespace and Gentle Shell refuses tilde while sharing its qualification predicate, as do ZCode bootstrap roots and Command Code's Windows home. tests/clients/client-path.test.ts exercises Windows/POSIX semantics on every host. |
| `src/clients/reasoning-controls.ts` | Ingress compatibility for effort-enum clients: `resolveThinkingEnabled(provider, modelId, options)` decodes toggle aliases into `thinkingEnabled` before strength policy runs, preserving an explicit thinking choice and canonical provider defaults/maps. `normalizeThinkingOptions` removes the alias when real effort is unsupported. |
| `src/integrations/registry.ts` | Canonical config/detection paths, current-provider-store declarations, source-preserving YAML declarations, the restore home rule, and client IDs. The registry and export builders share Pi, OMP and Hermes config paths through `src/clients/config-export-paths.ts`. Every client is written under the [writer lock](integration-writer-lock.md). The requests callers send are owned by [Client Contract](client-contract.md). |
| `src/integrations/target.ts` | Which file one operation reads, writes and records, and whether a write there reaches the client. |
| `src/integrations/config-io.ts` | Bounded regular-file loading and parsing; production reads reject symlinks and stop after 4 MiB, and writes past the same bound are refused so a mutation cannot strand a file it cannot read back. `src/lib/bounded-file-read.ts` starts its buffer from the opened size and grows only as needed, retaining the limit-plus-one overflow probe when a file grows concurrently and returning only bytes actually read. Values that cannot round-trip through the target serializer are rejected before mutation. A file that is not valid UTF-8 counts as unreadable, for disconnect and uninstall too, because what cannot be decoded would be lost from the parts we leave alone; the refusal names the file (`targetFailureMessage`). |
| `src/integrations/kilo-candidates.ts` | Inspects all Kilo global config candidates for unsafe files and a competing `provider.opencodex` block before status or any operation that adds or replaces a block. |
| `src/integrations/state.ts` / `src/integrations/unified-state.ts` | `state.ts` keeps the detailed `absent` / `current` / `stale` / `conflict` / `unsafe` safety classifier for writer and mutation decisions. Every status response also carries `unifiedState` from `unified-state.ts`, using exactly `off`, `on`, `modified`, `conflict`, `recovering`, or `unavailable`. Pending journal files from `src/integrations/interrupted.ts` take precedence as `recovering`; missing clients and unsafe reads become `unavailable`. The same projection is used by file clients, Aside and Hermes profiles, native integrations, gateway clients and Cursor. `src/integrations/route-intent.ts` uses the coordinated writer for each local Home/Child client, preserving ownership and per-client failure outcomes. `src/client/route-intent-apply.ts` binds native adapters and lifecycle/runtime fences; connected sync reads the exact served model IDs, preserves native IDs, and requires the published port to agree. Aside selects userIds from a manifest snapshot verified against the enumerated profile roster and rechecked before commit. Initial provisioning choices persist locally per link until the corresponding Home client revision changes; local opt-outs remain off-only. Disconnect clears a recorded initial selection atomically and leaves an absent selection unmaterialized. Receipts withdraw old success before mutation and attach each attempted intent digest. Off intents reconcile before model discovery; an unavailable served roster leaves enabled clients stale. Combo identity comes from the authenticated exact-GET route-catalog projection of public selectors and canonical keys, separate from intent, and an expanded `--fast` or `--<effort>` selector takes its listed base's key; discovery-bearing management reads remain denied. For a local-only opt-out, the final receipt includes `catalogPending` and its publication clears the Home proof. Disconnect drains Link-owned file routes before credential removal, refuses malformed or missing ownership evidence, and retains pending evidence on conflict; only a link-bound proof that no route apply began for the current connection exempts standalone ownership records from the missing-receipt refusal. Explicit recovery snapshots an owned conflict through the existing private overwrite journal before disabling its keys; unowned blocks and unsafe paths are never adopted. On a Remote Link Child, integration management refusals direct operators to local `ocx route to status` and `ocx route to sync`, and the Home's device-specific route status. A failed Aside sync reports an unknown outcome; Home profiles refer to the Home's roster, not the Child's. |
| `src/integrations/ownership.ts` | Durable ownership records: file, contribution fingerprints, exact paths, operation identity and [export naming policy](export-model-names.md). |
| `src/integrations/ownership-policy.ts` | Client-scoped declarations for fields a client is documented to derive after apply. It must never contain a broad format-wide exemption. |
| `src/integrations/writer.ts` | Apply, refresh, disable, and restore transactions, including snapshot-first ordering, compare-before-commit, and compensation. Freezing an input copies the proxy configuration and the model roster as plain data before the first await, so the plan a revalidation approves and the document that follows it read one input; an input that cannot be copied is refused rather than read twice. Aside captures the same configuration copy when its context is created, because its preference write edits the live configuration between the check and the profile writes. |
| `src/integrations/mutation-plan.ts` | The shared observation both a preview and a mutation read, and the value-free plan an operator confirms. It owns no IO of its own, takes no lock, and must never import `writer.ts`. |
| `src/integrations/store.ts` / `journal.ts` | One-root persistence for ownership records, operation history, snapshots, retention maintenance, and the pending changes that [crash recovery](integration-recovery.md) settles (`src/integrations/recovery.ts`, `interrupted.ts`, `settle.ts`). |

Native route materialization resolves Codex and Desktop paths from the device process environment. Under an effective first-party mode, Desktop enabled intent is current without a write and disabled intent is a conflict naming the mode switch, except on a connected Child whose intent is the inherited off (document value off with source builtin or default): route intent never creates first-party mode, so that off owns nothing there and is current without a write (`inheritedDesktopOff` in `src/client/route-intent-apply.ts`); a device-specific off, a local opt-out of an enabled value and the Home's own switch keep the conflict; Home gateway file and marker writes share picker/lifecycle/config exclusion with mode switches. Offline first-party CLI apply retains one cross-process lifecycle lease through settings, gateway removal, mode save and rollback; nested writers validate and reuse it. Connected off uses remote-store ownership. Explicit takeover of an edited, selected, settled remote-owned projection snapshots its current JSON privately before the ordinary pending transaction, retaining owner, token, path and selection checks. Approved external Codex providers retain the existing injector's URL routing contract. Aside off with no strict ownership record requires no account manifest. Owned legacy/profile records must still match a registered profile; missing registration or unreadable ownership remains an incomplete apply, with one exception owned by `src/integrations/aside-orphan-ownership.ts`: an owner naming a profile Aside removed from `accounts.json` is retired (only its `records.json` entry; journal and snapshots stay) when its canonical `u/<id>/models.json` is provably gone, meaning the Aside root and `u` are real directories, `u/<id>` is missing or a real directory inside `u`, and the file is ENOENT, all checked again with the manifest bytes and the record inside the Aside writer's settled transaction. A present file, a link, any other error, a changed manifest or record, and a missing `~/.aside` root (an unmounted relocation) keep the record and fail with a path-free `RouteIntentClientError` message that the materializer passes through instead of its generic one. Coverage: tests/clients/route-intent-aside.test.ts. The shared read-only cleanup inspection in `src/integrations/route-intent-disconnect.ts` proves no-op absence before stop requires a file-write credential; actual writers retain their lifecycle, token and ownership guards. Missing common receipts allow Link disconnect only when ownership and selected file-config absence prove no materialization occurred; Droid rows are inspected independently of the current model roster, refusing OpenCodex labels and local-listener endpoints. Local opt-outs validate and invalidate the common receipt before publication.

Factory Droid's explicit integration writes only documented `customModels` rows in
`~/.factory/settings.json` (`%USERPROFILE%\\.factory\\settings.json` on Windows). Each
row is addressed by its `model` and `OpenCodex:` prefixed `displayName`; `baseUrl` remains in the protected row value. Duplicate matches refuse. Rows whose model ID
or display name cannot be represented by that selector are omitted from both the
export document and managed fragments. A nonempty catalog that yields no rows refuses.
Direct and management exports use the live listener policy and refuse when Droid
would need an admission header. When a previously managed catalog becomes empty
or wholly unaddressable, classification still checks recorded fragment paths and
their fingerprints so disable can remove owned rows without deleting foreign edits.
The legacy settings guard also checks the recorded model IDs and endpoints when
those rows leave the current catalog. Apply and refresh still refuse an empty managed contribution.
The builder omits `apiKey` and unsupported metadata. The shared writer snapshots
prior bytes and refuses changed managed rows or unsafe paths. `src/integrations/droid-settings.ts` refuses
legacy `config.json` rows that share the exported endpoint, a generated model ID, or an
`OpenCodex:` display name, and any `customModels` override in
`settings.local.json`, because Factory merges those files with personal settings.
Apply and refresh repeat that competing-settings check after the target-file
compare and before taking a snapshot. The writer lock covers `settings.json` only, so a
competing settings file can still appear after this check and before the write.
No Droid file is written by detection or on the proxy request path.

### Droid reasoning defaults

The Droid page stores a sparse model-to-effort map in its owned model rows through
`extraHeaders.x-opencodex-droid-default-effort`. There is no separate proxy-wide
default. The single-client status projects the owned defaults and the current
export roster's declared effort choices into `droidReasoning`. Defaults use the
same path and competing-settings checks as status, including pre-resolved paths;
an ambiguous legacy model ID or managed endpoint suppresses the projected map.
Factory Droid may add top-level `id` and `index` while normalizing `customModels`.
`ownership-policy.ts` drops only those two fields from observations when matching an existing record, so
legacy rows preserve their saved `extraHeaders` default while the endpoint, `apiKey`, other
headers, effort values, and unknown row fields remain protected.

Preview and apply accept optional `droidReasoningDefaults`. Omission preserves
compatible owned defaults; an empty map clears them. A supplied map is validated against the
same roster used to build the contribution, and the contribution participates in
the preview fingerprint and frozen mutation input. Refresh preserves defaults only
while the exact namespaced selector remains in the roster and its current effort
list includes the saved value. Unsupported defaults are omitted from status and
removed from owned rows on refresh. Provider, model, and
combo alias names are mutable selectors rather than stable identities, so renaming
one removes the old managed row and its default; the replacement row starts without
a default. Refresh and Save / review changes omit the map unless the user has edited it, so an
unsupported saved value does not block unrelated refresh. Removing models uses the
ordinary removal preview. Disable and restore remove or restore the rows and their
defaults as one owned value.

The request preference is interpreted after initial Chat route selection and before
concrete dispatch under the [inbound effort contract](../data-planes/inbound-compat.md#droid-request-defaults).
It never authenticates a client or changes admission policy.
## WorkBuddy editions
`src/clients/config-export/agent-clients.ts` manages independent `workbuddy` and `workbuddy-ai` roots (`~/.workbuddy/models.json`, `~/.workbuddy-ai/models.json`). Both honor `WORKBUDDY_CONFIG_DIR`, then `CODEBUDDY_CONFIG_DIR`; relative overrides refuse. Rows retain proxy IDs, a full Chat Completions URL, a loopback placeholder and declared metadata. Ownership selects each `id` in object-form `models` or legacy root arrays. Foreign settings stay untouched; `validateApply` refuses hiding `availableModels` restrictions during apply/refresh; status, disable and Undo remain available. An unrepresentable model ID also refuses apply/refresh; its empty desired contribution lets status/disable verify and remove only recorded ownership, preserving foreign-edit checks. Project overrides may shadow user settings. Shared snapshots, drift checks and owned-catalog refresh apply. No client IO runs on inference paths. Doubao Desktop and Devin have no verified arbitrary-provider configuration contract and no managed integration.
## Cursor installed capability reads

`src/integrations/cursor-effort-table.ts` reads the installed agent bundle through one regular-file
handle, refuses final symlinks where supported, and caps bytes read even if the file grows after
inspection. Failure retains the static-table fallback. Parsed content is cached by path, mtime and
size; the returned table always uses the current install version, including on a cache hit.
tests/providers/cursor/cursor-effort-table.test.ts covers cache reuse, version refresh and unsafe files.

`src/integrations/cursor-detect.ts` looks for `cursor*` install roots under `/opt`, `/usr/share` and
`~/.local/share` on Linux and classifies each by `product.json` `nameLong`. When only a regular install
is found, `src/integrations/cursor-local-installer.ts` resolves the Private Inference installer that
Cursor's `cursor-local` update channel advertises for the host platform and architecture (only
`x64` and `arm64` on Windows, macOS and Linux map; any other host resolves to `unsupported-platform`
with no request) (`<updateHost>/updates/api/update/<platform>/cursor-local/0.0.0/manual-check/stable`, 4 s timeout).
The decoded manifest is capped at 64 KiB before JSON parsing. Only a bounded
`https://downloads.cursor.com/local-mode/` URL with a bounded version is accepted (a Linux
`.AppImage.zsync` delta-metadata URL is mapped to its sibling `.AppImage`); anything else
resolves to `available: false` with reason `unreachable` or `unusable-response`, and nothing is
requested when Private Inference is already installed or no regular install exists. The module never
downloads or launches the installer, and the lookup is never part of the polled status:
`GET /api/native-integrations/cursor` stays local, and `resolveCursorLocalInstaller` in
`src/server/management/cursor-integration-routes.ts` answers only
`GET /api/native-integrations/cursor/local-installer`, which the dashboard calls from an explicit
button and then renders the link. A failed or missing route (a hub that predates it) renders as
the unavailable case. tests/providers/cursor/cursor-integration-status.test.ts pins that a
regular-only status makes no remote request. tests/providers/cursor/cursor-local-installer.test.ts covers the
manifest shapes, failures, skip conditions, the OS/architecture mapping, blank versions, the cache
windows and request sharing. Answers are cached per update host and platform (30 minutes after a
success, 5 after a failure) and concurrent lookups share one request, so repeated presses cost at
most one bounded wait per failure window.

## Data Flow

```text
client registry + export context
  -> build managed contribution
  -> load and parse current config
  -> classify exact recorded fragments
  -> snapshot prior bytes (on a size refusal before mutation, the store discards its unused snapshot by validated client/operation IDs; committed, owned, or uncertain evidence survives; report cleanup failures with its recovery path)
  -> merge or remove only recorded paths
  -> compare current bytes again
  -> pending file, then atomic write
  -> ownership record + operation journal, then remove the pending file
```

A generated contribution that raises `UnrepresentableSelectorError` produces an `unsafe` / `unresolvable-path` status for that client. The shared reader and mutation observer catch only that typed refusal: preview returns an unsafe plan with `canApply: false`, and mutations return the existing unsafe refusal (HTTP 409). Other clients in the status collection remain visible, and unexpected construction errors still propagate.

Status and mutation must use the same classifier. A special case added only to a status endpoint
would let refresh or disable disagree; a special case added only to a writer would bypass the state users saw.
[GitHub Copilot Desktop App](github-copilot-app.md#row-ownership) uses the same lifecycle with a logical row snapshot instead of file bytes. Its distinct preview and HTTP 409 refusal reasons distinguish linked sessions, active model use, and settings that cannot be safely backed up.

## Read-only mutation plans

The CLI owner `src/cli/integration-preview.ts` exposes the same preview and optional flat operation/planFingerprint binding. `src/cli/integration-plan-dto.ts` validates structural plans for the CLI and dashboard. `src/cli/integration-input.ts` preserves exact profile/default-map intent. Droid map omission inherits, explicit entries replace, and clear sends an empty map. `src/cli/integration-journal.ts` retires confirmed history entries through existing owners and reports snapshot cleanup separately; `src/cli/integration-aside-sync.ts` uses the established attested sync helper unchanged. Neither command creates new management authority. Each fingerprint-bound file toggle or restore obtains its own passive roster before joining a mutation; the flight key includes its roster identity, and the owner revalidates the frozen plan under the writer lock. A retired roster refuses without discovery; requests holding the same current roster can share a flight. tests/server/management-export-model-names.test.ts covers retirement and joining.

An operator confirming apply, overwrite, disable or undo is agreeing to consequences they were never shown. A plan is what shows them, and it is only trustworthy if it describes the operation that will actually run.

One observation serves both. `mutation-plan.ts` owns the read, parse, contribution build, record
selection and classification that the writer used to perform itself, so a preview and the mutation
it authorizes cannot disagree. The direction is strict: state, ownership and merge feed the plan;
the plan feeds the writer and the preview routes. The plan module must never import the writer.

Preview and mutation differ in exactly two ways, and both are declared rather than implied.
Pending-prune maintenance and client transaction recovery each write, so they are explicit options
with no default that a preview passes as false. And a preview takes its model roster from the
retained export snapshot instead of gathering one, because discovery refreshes credentials and
writes the provider cache. With no usable snapshot the request is refused, which covers a cold
process and equally a snapshot retired because the configuration or the provider cache moved. The
roster is gathered and projected from a detached copy of the configuration
(`src/config/admitted-identity.ts`) taken before the gather, so an edit that lands mid-load changes
neither half of the result. `src/server/management/model-rows.ts` revalidates the admission and gathered
cache revisions before committing the [new-arrival policy](../catalog.md#shared-catalog), then captures
the resulting configuration for projection and retention. A superseded gather applies policy only
to its detached projection and retains no snapshot; a failed discovery commit refuses the export.
The identity a caller carries between a preview and the
mutation that confirms it is process-local and opaque, and describes nothing about the
configuration. The Integrations collection read populates one when discovery succeeds and the configuration can be
identified, so the page an operator opens before confirming anything is the usual way back rather
than a guarantee.

Each operation is decided the way that operation decides it. Apply checks installation and
admission before the classifier and reports a conflict ahead of unsafe; disable asks neither,
because removing what we wrote from a file that still exists is meaningful regardless of
installation; restore reads the journal row and the target's bytes and never parses, so a file
that is readable but unparseable is still restorable. An operation that would write nothing says so and names no places.

Published paths are declared, not inferred. Every client states where its managed fragments live,
a path is emitted only on an exact template match, and the string emitted is the template rather
than the observed path, so a dynamic position renders as a wildcard and a value cannot leak. A
path outside the declaration is refused rather than described: an ownership record accepts
arbitrary strings and is not a validation authority.

The fingerprint covers every input the decision rests on, including the roster, the observed
install kind and the admission predicate, and for restore the snapshot's actual bytes rather than
only its operation id. A confirmed mutation re-plans the coordinator's frozen input with the lock
held, before any snapshot, write or journal row, and separately checks that the snapshot it
captured is still current; the roster and that identity are read together so the check cannot
validate one snapshot while the mutation writes another. Aside is the exception that proves the
placement: it persists preferences and imports journal rows before any writer lock, so its check
runs once profile and path selection is frozen and before those writes.

The fingerprint is an optimistic token, never authorization. Management authentication and every
ownership rule still decide whether a mutation may happen, and the writer's own
compare-before-commit guard is unchanged.

Gajae export and managed refresh share the loopback-only provider builder. It writes the
non-secret `LOOPBACK_API_KEY_PLACEHOLDER` as `apiKey`, so the client can activate the provider
without a separately populated environment variable. The managed contribution owns only the
provider block in `models.yml`; default presets and proxy routing in `config.yml` remain user-owned.

TOML temporal scalars cannot survive the JSON-cloned merge representation with their types
intact. The common parser refuses documents containing them before either status or mutation
proceeds, including nested arrays and inline tables. Quoted date strings remain supported. YAML serializers quote leading-dot numeric strings, including exponent forms, in keys and values to preserve their string types. OpenCode's JSON or JSONC, OpenClaw's JSON5, Kimi Code's TOML and [Gemini CLI's two files](gemini-cli.md) are patched in place through `src/integrations/source-patch.ts`: only the owned entries change, and every comment, the key order and unknown keys stay as they are. The result is parsed again and has to equal the semantic merge. `src/integrations/json-source.ts` refuses when a comment stands inside an owned entry that would go, or when an owned key is written twice. An edit beside the owned entries leaves these clients `on`. Kimi Code's `config.toml` is patched by `src/integrations/toml-source.ts` (#9152): only the owned `[providers.opencodex]` and `[models."opencodex/…"]` tables are replaced, so comments, `[[array]]` tables and sibling edits survive, and unsupported layouts are refused. A comment after a multiline string's closing quotes prevents removal of its table. A `#` inside the string is data.

## Catalog visibility

Management export and CLI export apply the canonical routed catalog visibility filter before
serialization: provider selections, disabled models, and pending initial selection all constrain
the client roster. The full management list remains available for selection. Native rows retain
their existing visibility rules.

## Owned catalog convergence

Visibility, selected-model and preset writes refresh owned catalogs after persistence. Explicit sync also refreshes OpenCode, Kilo, Command Code and default-profile Hermes. Catalog changes, explicit sync and unattended refresh include DeepSeek Harness Desktop (`dsh`) and TUI (`dsh-tui`). Pi and Aside stay server-owned. The shared file refresh loads the filtered roster once on demand, skips unowned clients and reports refusals independently. Background refreshes wait for one another and for requested refreshes. Requested refreshes wait only for background work.
Management requests capture the client registration before dispatch. Saves that converge the Codex catalog schedule delivery 500 ms after convergence, even with an unchanged catalog or scheduled refresh disabled. A configuration mismatch allows one retry after 500 ms with fresh settings while the same owner and revision remain current. A new delivery supersedes pending and in-flight saves. Replacing the registration invalidates them and prevents late convergence from scheduling work on the next server.
Both save delivery and a scheduled change to the served set call `syncEnabledClientIntegrations` unattended from `src/server/background-lifecycle.ts`. They skip Cline and Gentle Shell, respect hub and sibling restrictions, and refresh only existing Grok fences, selected Desktop gateway profiles matching the last applied bytes (preserving static, hybrid or discovery mode), and owned file and Aside blocks. Hermes updates its managed `providers.opencodex` range byte-wise. Hand edits and never-connected blocks remain untouched.
The coordinated writer's synchronous `guard` rejects stale deliveries and revoked or released owners. A later delivery may select a surviving owner. The projection's configuration snapshot must remain current except for Desktop's applied fingerprint and timestamp. Grok rechecks its complete fence and refuses symlinked config or backup paths inside the synchronous injector, then revalidates admission and unchanged regular-file bytes in the no-follow writer's pre-rename hook without copying a backup.
Implicit refresh operations use distinct flight keys: overlapping desired catalogs return busy rather than joining a write of a different catalog and reporting false success. An implicit refresh of an owned file client whose home was removed afterwards is left alone: `refreshOwnedIntegration` in `src/integrations/owned-refresh.ts` returns `null` for the writer's `not_installed` refusal, exactly as for a never-connected client, so a model toggle or sync no longer reports "<client> is not installed" for a client the user uninstalled. The ownership record is kept, so a reinstall resumes refreshing, and explicit enable still refuses with `not_installed`. Aside keeps its per-profile report. tests/clients/sync-client-integrations.test.ts covers the left-alone and Aside-report cases; tests/clients/integrations-writer.test.ts covers the explicit-enable refusal.
Hermes refresh is limited to the [default profile](hermes.md); named profiles expose stale status and require explicit Apply. A current contribution returns unchanged before `src/integrations/hermes-refresh.ts` checks actual preflight bytes against the ownership fingerprint. When a catalog update is pending, that check refuses even edits outside managed fragments until the change is explicitly applied. An unchanged refresh or Apply does not adopt a new baseline.
On a sibling instance ([Codex home](../codex-home.md#codex-home)), including one identified from another home's managed client destination, `src/integrations/catalog-refresh.ts`
and `syncEnabledClientIntegrations` in `src/server/management/config-routes.ts` refresh nothing: the
client files name the live owner's port, and a refresh from the sibling would re-point them at its own.

## Fast model selectors

The serving proxy resolves `fastRowAvailable` on every management model row, including its
`fastRows` setting (default true), canonical eligibility, native upstream tier evidence, and
exact-ID collisions checked before disabled rows are filtered. Management and CLI projections
carry the boolean into the shared client serializers. Only true creates an additive `--fast`
selector, preserving the underlying provider, model ID, modalities, limits, and effort metadata.
False or missing metadata never causes local inference, so old or disabled remote hubs remain
authoritative. Existing client configs receive the entries on export or managed refresh. A Dashboard
save refreshes enabled native clients and already-owned file integrations when the running proxy port
is available; otherwise the operator refreshes the integration or client catalog explicitly.

## Model output limits

OpenCode, Kilo, Pi-family clients, OMP and Gajae use the catalog row's `maxOutputTokens` before generated metadata (including provider aliases).
`toExportModel` in `src/server/management/model-rows.ts` and `opencodeCatalogFromProxyRows` in `src/cli/opencode.ts` carry it as `maxTokens`.
Required budgets for unknown limits start at 32000. A saved `defaultMaxOutputTokens` or a matching registry default can raise this up to half the context window.
Clients that can omit unknown limits still do. The request default never supplies a public `/v1/models` capacity.
Every output limit is clamped to the authoritative context window; absent context still omits both limits. Fast rows preserve these limits.

`src/clients/config-export/model-metadata.ts` carries a valid explicit input budget without a guessed fallback,
clamping it to context. `src/clients/config-export/reasoning-metadata.ts` preserves the distinction between
an unknown effort ladder and an explicit empty ladder, canonicalizes declared efforts (including `none`),
and carries only an authoritative valid default. A default outside an explicit ladder is omitted rather
than reviving a cleared capability. Exporters do not invent a medium default for reasoning models.

`src/server/management/model-row-export-metadata.ts` resolves custom-row inheritance without
backfilling the stored override fields the editor reads. Management rows attach `exportMetadata`;
its presence makes even an absent default authoritative; the shared `resolveExportReasoningAxes` helper in `src/clients/config-export/reasoning-metadata.ts` keeps management and CLI exports aligned, so export/launcher projections cannot fall back to the picker's synthesized medium/low preference. Declared empty ladders survive. Management and CLI export projections preserve independent `supportsReasoning`, `supportsThinkingToggle`, `supportsReasoningEffort` and `defaultThinkingEnabled` fields, including explicit false; absent axes remain unknown. An empty effort declaration does not disable a declared thinking toggle. `supportsReasoningEffort: false` prevents legacy ladders from advertising strengths. Metadata projections carry capability truth without synthesizing effort choices. At the Codex, OpenCode and Kilo effort-enum boundaries only, toggle-only models encode off/on as `none`/`high`, with their default taken from `defaultThinkingEnabled`; fixed reasoning creates no picker, while effort-only and combined controls retain real strengths without synthetic top tiers. Legacy unknown capabilities keep their prior behavior: positive effort support alone, which can be inferred from an existing ladder, does not opt a Codex row out of its previous max/ultra synthesis. Explicit toggle-axis declarations and negative reasoning/effort capabilities still constrain that projection exactly. Legacy variant maps disable client-generated choices that the model does not support; client-owned labels may still display “High”. tests/clients/client-export-reasoning-controls.test.ts covers generic capability combinations and Codex projection, tests/clients/client-export-effective-metadata.test.ts covers routed/custom projection parity, and tests/server/api-catalog-route.test.ts checks independent public API flags without a fake effort list and client exports with upstream fetches stubbed.
OpenCode V1 and Kilo use model `options` defaults and variant maps; OpenCode V2 uses model
`settings` defaults and native variant arrays. OpenCode's provider default is Responses (V1 `@ai-sdk/openai`, V2 `@opencode/ai/providers/openai-compatible-responses`); a concrete `provider/id` row switches to Chat through `provider.npm` (V1) and `package` (V2) only when its explicit route resolves to an `openai-chat` upstream with key or local auth for both inbound wires. Native, combo, policy and unresolvable rows stay on Responses; Kilo stays on Chat.
Declared variants, including `none`, override those defaults. V2 always writes an array, empty
when no choices are declared; legacy OpenCode and Kilo reasoners without adjustable efforts disable
every synthesized rung. An unrelated disabled sentinel cannot remove generated IDs from their
merged variant maps. Neither adds selectable choices. Known reasoning on Chat entries uses the proxy's
`reasoning_content` compatibility field for streaming and replay; Responses entries omit it. Upstream effort pinning remains
proxy-owned and is not bypassed by client variants.
V2 emits native capabilities only with a known tools boolean (required by its schema); unknown
tools leave capabilities absent and known image input survives through legacy modality migration.
tests/clients/client-export-live-wire.test.ts opts into real binaries through
`OCX_TEST_OPENCODE_BIN` / `OCX_TEST_KILO_BIN`, using isolated homes and local mock upstreams;
it verifies wire efforts, suppression, tools, reasoning replay, images and the real proxy chain.

## Model input capability exports

All registered integrations consume the shared catalog, including [Anthropic seed image metadata](../runtime.md#capability-aware-image-admission), through their existing schema-specific exports:

| Client | Per-model output |
| --- | --- |
| OpenCode V1, Kilo | `attachment`, `modalities.input` |
| OpenCode V2 | native `capabilities.input`, `capabilities.output`, and known `capabilities.tools` |
| Pi, OMP, Prime, Aside, omo, Gajae, DSH | `input` (text/image only) |
| ZCode | `modalities.input` (text/image only) |
| Cline | `modalities.input`, `supportsVision` |
| Hermes | `supports_vision` (see below) |
| OpenClaw | `input`, filtered to declared text/image/video/audio; omitted when none remain |
| Kimi Code | `capabilities` gets `image_in` for declared image input and `thinking` when an effort ladder is exported; omitted when neither applies. A declared ladder becomes `support_efforts` limited to Kimi Code's `low`/`medium`/`high`/`xhigh`/`max` in that order (`ultra` and other values dropped), and a declared default in it becomes `default_effort`; an empty or unsupported ladder, or an explicit `supportsReasoning`/`supportsReasoningEffort: false`, emits no effort fields (#8095) |
| MiniMax Code | No per-model image capability field emitted |
| Raycast | `abilities.vision.supported` |

No exporter infers image support from a model name. Existing client eligibility filters and ownership/refresh rules remain unchanged; exports do not add fields to schemas without a supported mapping.

## Hermes Model Capabilities

Hermes cannot infer custom-provider capabilities from its built-in registry. The OpenCodex
provider therefore emits `models` as a mapping keyed by the canonical namespaced selector. An
explicit catalog modality list containing `image` becomes `supports_vision: true`; an explicit,
non-empty list without `image` becomes `false`; an absent or empty modality list keeps an empty
model object so Hermes receives no guessed capability. OpenCodex does not emit `supports_video`
because its authoritative input-modality vocabulary currently has no video value.

> Decision record: [ADR-0090](../decisions/ADR-0090-hermes-model-capabilities.md). Profile selection and per-profile ownership: [Hermes Profiles](hermes.md).

## Hermes session affinity

Hermes exports include `session_affinity_header: session-id` on the entire OpenCodex provider,
independent of the model roster. This is a header name: Hermes generates the conversation-scoped
value. No static session identifier or protocol switch is emitted, and upstream header-forwarding
rules remain unchanged. Hermes must support the documented per-provider affinity option to use it.
Changing `session_affinity_header` to `x-hermes-conversation-id` configures a log-only correlation
fallback, removing native session affinity and lane scoping; `session-id` remains the generated default.

`src/integrations/ownership-policy.ts` recognizes exactly one predecessor: an owned Hermes block
without this setting. The block may remain unchanged or have gained only the supported value; after
removing that field, its exact or recorded semantic fingerprint must match the previous record.
Client, config path and fragment-path ownership still apply. Other edits remain conflicts, and
after adoption the affinity field is fully protected, including against deletion.

Legacy blocks report `stale` until an explicit Apply records the new contribution. Implicit refresh
leaves both their configuration and ownership unchanged, reporting that Apply is needed; this also
defers catalog updates until Apply. Once upgraded, normal refresh resumes and preserves affinity.
Replace emits the setting too. The existing source-preserving YAML, snapshot and restore paths
remain authoritative. tests/clients/integrations-hermes-affinity.test.ts exercises the real writer
against temporary client homes, including exact-workaround adoption, refusal, refresh and undo.

## Ownership Axes

`fileFingerprint` records the exact whole-file result for restore and for serializers that may lose
comments. `blockFingerprint` records the exact generated contribution and detects catalog, model,
port, or provider drift. `fragmentPaths` bounds disable to the paths OpenCodex actually created.
New records pair the exact contribution fingerprints with semantic fingerprints that recursively
sort JSON object keys while preserving array order. Existing records without the semantic companion
fall back to comparing the recorded generated contribution when the catalog has not moved. This
keeps old records readable while preventing a client's formatting-only key reorder from
masquerading as a protected edit. On the shared JSON files for Qoder, Qoder CN and OpenCode, a clean Advisor MCP companion write advances `fileFingerprint` but not the journal `resultFingerprint`, so Undo sees drift and requires confirmation.

> Decision record: [ADR-0091](../decisions/ADR-0091-ownership-axes.md)

Clients normally protect every field in every recorded fragment. A client that writes documented,
runtime-derived fields back into an owned fragment may additionally record:

- `refreshablePaths`: the exact document paths that client may derive for this operation;
- `protectedBlockFingerprint`: the contribution fingerprint after only those paths are removed.

The paths are stored with the operation instead of recomputed from the latest catalog. That keeps a
later catalog expansion from silently widening what an older ownership record allows. Malformed or incomplete policy records fail closed.

## ZCode Runtime Metadata

ZCode 3.8.1 persists model defaults into `provider.opencodex.models.*` after OpenCodex writes the
provider. The accepted derived paths are deliberately narrow:

- `reasoning` for model IDs emitted by that apply;
- `limit.output` for model IDs emitted by that apply;
- `limit.context` only when OpenCodex emitted no authoritative context for that model.

Provider identity and connection fields (`name`, `kind`, `enabled`, `source`, and every `options`
member), model membership, model names, modalities, and authoritative context limits remain
protected. Changing any of them stays `conflict / foreign-edit`.

Records written before the protected fingerprint existed can recover from ZCode-derived metadata
only while the desired contribution is still identical to the one recorded at apply time. If the
catalog also changed, the old record cannot distinguish catalog drift from a foreign edit and must
fail closed. A successful refresh writes the new operation-scoped policy.

> Decision record: [ADR-0092](../decisions/ADR-0092-zcode-runtime-metadata.md)

## A store the client no longer reads

A client may move its provider list to a different file between releases and keep the old one
reachable only through a one-shot import. That import runs on an install that has never created the
new file and never again, so every later write to the old path is read by nobody. ZCode 3.14 is the
instance this rule was written for: the apply was correct, the ownership record was correct, the
journal row was correct, and no model appeared in the client.

A client in that position declares `currentStore` in the registry. The declaration is not only a
location: it carries the text format of that file, the contribution shape its reader understands,
and the predicate that decides whether a document on disk is a version whose shape has been
observed. Naming the store without the last three would be naming a file we cannot write.

`src/integrations/target.ts` turns that declaration into the one answer every surface uses: which file this operation reads, writes, journals and records, and whether a write there reaches the client. It decides from three facts, in order:

1. No declared store, or no store on disk — the config file, unchanged, unless the declaration's `missingStore` says the client still reads the absent store; that is an ineffective write carrying its remedy; status rows and refused previews also publish `supersededReason` and the store's `missingStoreDocument`, so the dashboard names what to create in its own language. A client that has never run still imports what we write there, which is why the rule keys on the store's presence rather than on a client version.
2. This project's own block already in one of the two files — that file. Disable removes what we wrote from where we wrote it, and no apply leaves a block in one file while writing another.
3. Otherwise the store, and only when its schema establishes.

ZCode resolves absolute `dataBaseDir` from the default-home `~/.zcode/v2/setting.json` through the caller's `IntegrationIO`, moving data to `<base>/.zcode/v2`. `ZCODE_DATA_DIR` overrides the `.zcode` root directly; `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` overrides the store. Native `ZCODE_DATA_BASE_DIR` is not an alias.
The registry resolves config, detection and store from one bootstrap read. Synchronous observations re-read after coordinator awaits; store-lock and restore probes share the injected IO. Malformed, unreadable or relative settings refuse apply/overwrite/refresh as an unknown active root. Only a present explicit provider file can establish the store independently.
Default ZCode bootstrap path resolution uses the same bounded regular-file reader as integration operations. A final symlink, FIFO or file above 4 MiB leaves the active root unknown. A missing bootstrap file or valid settings without `dataBaseDir` uses the default root; failed reads never fall back. An explicit `ZCODE_DATA_DIR` still bypasses bootstrap discovery.

Owned legacy config and default-root store paths retain their fingerprints and recovery evidence after relocation: refresh refuses, disable and undo use the original file, and an older undo refuses while a different path owns the record. Unknown settings retain recognized historical recovery targets; an unrecognized prior selector must be restored before mutation. Contract: tests/clients/integrations-current-store.test.ts.

Four properties are load-bearing:

- The store is observed through the same `IntegrationIO` seam as the config file, so status and
  mutation cannot disagree about which file an operation is about. Only proven absence permits
  legacy writes; failed observations and non-file stores refuse apply/refresh as unestablished.
- The ownership record, the journal row and the undo guard all follow the target rather than the
  client. A row naming the store is restorable because the guard asks whether this client still
  names that location, not whether it is the config file.
- The refusal is bound into the plan fingerprint together with its reason, so a confirmation taken
  before the client created its store cannot be committed afterwards — and neither can one taken
  before the store's schema version moved under an unchanged path.
- Disable is never gated on it. Removing bytes this project wrote from the file it wrote them to is
  unaffected by where the client reads, and refusing it would leave the block unremovable through the tool.

Writing the store does not relax ownership anywhere. The store keys a model rule by the pair
`(providerId, modelId)`, so the managed path names both: a selector naming only the model would
match another provider's rule for the same model and replace it. A rule carrying this project's provider id that no record accounts for — including one the client's own migration created — is a conflict, and the explicit overwrite remains the only way past it.

Persisted selector segments have two disjoint grammars owned by `src/integrations/merge.ts`.
An unversioned `[field=value]` segment is permanently a one-criterion selector; commas and later
equals signs remain part of its value, so an older ownership record keeps naming the same element.
New multi-field selectors use the explicit `[v2:field=value,field=value]` grammar and are emitted by
the shared formatter. A segment beginning with that reserved marker but failing the complete v2
grammar is unreadable rather than a plain key or a v1 selector, so malformed persisted bytes cannot
silently select a different element.

A store whose schema cannot be established is reported, never merged into. That file holds the user's other providers and the client rewrites it on its own, so asserting a nesting we have not
observed would trade a silent no-op for a silent loss. Status reports the store beside the file
state rather than folding it into the state: `current` remains the truth about the file, and the
notice appears only when the client reads some other file than the one the state is about.

Deleting the client's store to re-trigger its own import is not implemented and must not be. It
discards every provider the client keeps there.

DSH 0.1.7+ imports `$DSH_HOME/settings.yaml` into the first profile it starts and renames it to `settings.yaml.imported`.
Desktop (`dsh`) and TUI (`dsh-tui`) independently manage the hot-reloaded provider in `profiles/desktop/cordis.patch.yml` and
`profiles/dsh-tui/cordis.patch.yml` respectively. A home patch would replace the whole `llm-pi-ai` config.
For a missing patch, `registry.ts` and `target.ts` refuse Apply if the profile has `package.json`. TUI also checks Desktop’s
manifest and patch. TUI falls back only when both patches and both manifests are confirmed missing. A failed check, non-file or dangling link blocks fallback. Disable can leave an empty `providers: {}` map in the legacy file. Only one client may own `llm-pi-ai.providers.opencodex` in `settings.yaml`. A missing block keeps its owner until Disable succeeds. A pending peer write reserves its target, or blocks the peer if its target cannot be identified.
`merge.ts` keeps a sequence root. `IntegrationTarget.sourcePreservingYaml` targets `[id=llm-pi-ai].config.providers.opencodex`.
The patcher preserves the row’s position, dash and indentation, supports only `[]` in flow style and removes created selector-only rows.
Writes lock `settings.yaml.lock` and then the profile’s `package.json.lock` when its directory exists. After revalidation, the writer checks for newly available locks before mutation.
Restore refuses to recreate a missing profile directory unlocked or to replace current profile ownership with a legacy snapshot. Disable and recovery require the original `DSH_HOME` spelling. A missing sibling profile directory does not block an existing, distinct profile under the same home. Shared legacy targets, ambiguous aliases and pending writes remain guarded. A conflict with a shared owner exposes `sharedOwner` so the dashboard can direct the user to finish recovery and run `ocx client off <owner>`.

## Verification

Behavior changes require real writer tests against a temporary home and state store. At minimum,
cover accepted derived metadata, protected connection edits, protected authoritative context,
catalog changes after a derived rewrite, and legacy-record fail-closed behavior. Synthetic
fingerprint-only tests are supplementary; they cannot prove the status and writer paths agree.

## Remote connection lifecycle

`src/client/lifecycle-lock.ts` keeps the stable per-user lifecycle database across release. On Windows it freshly verifies an already-private runtime directory before repeating inheritable ACL changes over its descendants; wrong or unverified ACLs still require hardening. Database-file hardening and exclusion are unchanged. See the [ACL contract](../ops/service-and-sidecars.md) and tests/windows/windows-lifecycle-root-acl.test.ts. Remote clients journal and restore native integrations locally while model traffic travels directly to the hub. Catalog writes occur only after protocol negotiation and full remote schema validation. The management relay is launcher-scoped and fixed to the connection's management origin. Claude/Codex launch behavior remains integration-scoped. Key rotation and recovery align both the local connection credential and the connection-owned Desktop profile before reporting completion. Disconnect restores owned Desktop settings and native integrations locally without automatic hub-key revocation or usage mirroring. Interrupted cleanup remains recoverable for the same connection; conflicts prevent a full-cleanup claim. `cleanupConnectedFileRouteIntent` in `src/integrations/route-intent-disconnect.ts` also serves orderly Link shutdown through `src/client/stop-file-routing.ts`: the same ownership receipt, pre-link originals and local opt-outs decide each file removal, while the stop caller supplies its served-connection/runtime fence and keeps the saved connection. Explicit disconnect keeps its separate pending-disconnect guard and native cleanup. See the [Link shutdown contract](../remote-link.md).

## Local destinations on a hub

A client running on the proxy's own machine has two destinations, and they are resolved
separately by `src/lib/local-destinations.ts`. Inference (`localInferenceDestination`) is
`127.0.0.1` on the unauthenticated loopback listener's effective port when that listener is
enabled, otherwise the public port on the bind address — `127.0.0.1` for a loopback or wildcard
bind, and the tailnet or LAN address otherwise, where no loopback data socket exists at all. So
`ocx claude`, the `system-env` injection, the Claude Desktop profile, the Cursor gateway value,
the gateway-model cache, the routed vision self-fetch and the API-access loopback fallback all go
through that resolver rather than composing the port themselves. Management
(`localManagementOrigin`) is the hub's loopback `hub.managementIngress` when enabled, otherwise
the public bind address, and the caller supplies the management credential. `fetchClaudeCodeState`
is that resolver's caller: it sends the local admin token to the management ingress, or — with no
ingress — to the bind address, and either destination is host-local and never reaches an exported
client configuration. Management authentication has no loopback bypass and the data-loopback
listener serves no `/api/*`, so these two must never be collapsed into one base URL, and an admin
credential must never be written into an exported client configuration.

Both resolvers share the same fallback shape, and the inference one additionally reports whether
its destination demands data-plane admission: the loopback listener and a genuinely loopback bind
need no credential, while a wildcard or tailnet bind does. Each caller either attaches that
credential — the `OPENCODEX_API_AUTH_TOKEN` / service-token-file / `apiKeys` ladder, never the
admin token — or logs that it is degrading. Composing `http://127.0.0.1:<public port>` by hand is
what produced a dead socket on a tailnet-bound hub in the first place.

## Aside profile ownership

The local CLI sync shares one absolute deadline across listener attestation and the
capability-bearing POST, even if the listener keeps sending partial bytes.

Aside discovery projects only registered numeric account IDs, labels and current status. Catalog
paths derive from the configured root/u/id, never from browser profilePath. Guarded filesystem
identity and IO apply to status and writes; internal resolved path pairs survive async freezing. The block carries Pi's two `compat` keys: `sendSessionAffinityHeaders` makes Aside send its session ID as `session_id`, `x-client-request-id` and `x-session-affinity`. Prime omits that key because its support is unverified.

`asideProfileSync` owns desired all-profile defaults and per-profile overrides. The legacy
connection defaults all profiles on; explicit per-profile changes materialize that default and
pin one legacy root owner before changing it. Sibling stores remain independent. Policy saves
precede coordinated writes under one scoped flight, and actual file state/refusals remain
separate. Restore reconciles target intent from validated snapshot ownership without changing
sibling policy. Profile journal views retain source-store provenance for older legacy entries. A profile that is off beside a stale block is never re-enabled automatically; the CLI names its preview-then-enable recovery (`src/cli/aside-profile-recovery.ts`), and a malformed policy that falls back to all-off produces a load-time warning.

The shared atomic replacement publisher also identifies explicit Remote Workspace file writes as `remote-workspace`; its isolated owner and support limits are documented in [Remote Workspace](../remote-workspace.md).

## Gentle Shell home discovery

The `gentle-shell` client reuses Pi's serializer/options but stamps its own ownership identity for `providers.opencodex`. The registry resolves config and detect paths from one bootstrap read per observation; export uses that same resolver. Owned-catalog refresh includes this client, while Pi's existing path and behavior remain unchanged.

`src/clients/gentle-shell-path.ts` resolves the persistent launcher home from `GENTLE_SHELL_CONFIG` (default `~/.gentle-shell/config.json`) and its `home` selector. Saved custom paths win over `GENTLE_SHELL_HOME`; isolated/default selection uses that variable or `~/.gentle-shell/agent`. Malformed JSON follows the launcher's isolated fallback, but an unreadable, unsafe or oversized bootstrap refuses discovery. Relative paths (including literal `~`) refuse: a proxy cannot infer another process's working directory. One-off launcher flags are not observable by this integration.

Link mode and destinations aliasing Pi's default, configured or preserved original home refuse with a Pi-integration remedy. Canonical existing ancestors and existing file identities catch directory aliases and hard-linked catalogs. The resolver never changes launcher preferences or client files. The existing writer retains responsibility for target validation, ownership, snapshots and atomic replacement.

## omo variants

"omo" names three products, and each surface here serves exactly one of them:

| Variant | Its own evidence | opencodex surface |
| --- | --- | --- |
| Pi-based omo (senpi engine) | `~/.omo/agent`, or `OMO_CODING_AGENT_DIR` / `SENPI_CODING_AGENT_DIR` / `PI_CODING_AGENT_DIR` (`omoAgentDir()`) | the `omo` file integration and tab, `providers.opencodex` in `models.json` |
| Codex-based omo (LazyCodex) | `[plugins."omo@sisyphuslabs"] enabled = true` in `$CODEX_HOME/config.toml` plus `.codex-plugin/plugin.json` or `lazycodex-install.json` in an installed copy under `$CODEX_HOME/plugins/cache/sisyphuslabs/omo/<version>/` (`detectLazyCodex()` in `src/clients/lazycodex.ts`) | role model pins and the omo.jsonc mirror below, in their own section of the omo tab |
| OpenCode-based omo (oh-my-opencode) | its config under OpenCode | none; nothing here reads or writes it |

`~/.omo` alone identifies none of them: Pi-based omo and LazyCodex both use it.

### omo (Codex / LazyCodex) role models

Separate from the `models.json` provider integration above, and only when `detectLazyCodex()`
reports LazyCodex installed, `src/clients/omo-role-models.ts`
mirrors a dashboard or `ocx agent roles set` pick into `[codex].agents.<role>.model` of
`~/.omo/omo.jsonc`, which LazyCodex 5.1.1 and later reads. The home is resolved the way omo
resolves it: `HOME`, then `USERPROFILE`, then the OS home. This write has no ownership record,
snapshot, or journal. It changes the role's `model` when the request carries one (an effort-only save keeps it, and creates an absent entry only to hold `reasoning`) and, when the request carries an effort, its `reasoning` (Codex `none` becomes `off`; a level LazyCodex lacks, such as `ultra`, removes a stale `reasoning`; an effort of JSON `null` removes `reasoning` along with the role file's `model_reasoning_effort`; a model-only save keeps it). `planOmoRoles` edits those members in the text of the file through
`src/integrations/json-source.ts` and compares the parsed result with the intended document. All other text stays, comments included.

It never creates the file and never writes one it would damage: a missing file reports
`absent`, a document that is not an object or whose `[codex]`, `[codex].agents`, or role entry is
not an object, or a document with more than one leading BOM reports `invalid`. So does an edited member that is written
twice, or one to be removed with a comment between its key and value. The management
response carries that status. The dashboard retains each role’s warning across a batch. The role TOML write described in
[subagents](../subagents.md#per-role-model-pins) is not rolled back by a skipped mirror.
The loader binds validation and reading to one file descriptor and rejects a path whose
directory entry no longer identifies that opened regular file. Device and inode comparisons use
bigint stats to preserve exact identities. On POSIX, `O_NOFOLLOW` rejects
symlinks at open and `O_NONBLOCK` lets the regular-file check reject a FIFO without waiting
for a writer. Windows omits those POSIX flags and retains the descriptor/path identity checks;
those checks do not claim POSIX no-follow open semantics.
An explicit `null` in any of those three places counts as not an object. A file that exists but
cannot be read lists as `unreadable`, so the role table still loads, and a save reports
`write_failed` for the mirror.
Without LazyCodex, `GET /api/codex-agent-roles` answers `lazycodex.detected: false` with no roles
and without opening omo.jsonc, and `PUT` answers 409 `lazycodex_not_detected` before touching a role file.

## Kilo global JSONC

Kilo owns only `provider.opencodex` in the first existing global file among `kilo.jsonc`,
`kilo.json`, `opencode.jsonc`, `opencode.json`, and `config.json` under `~/.config/kilo`
(`XDG_CONFIG_HOME` relocates that directory); when none exists, the destination is
`kilo.jsonc`. Parse accepts one leading UTF-8 BOM, JSONC comments (including CR, LF and CRLF line endings) and trailing
commas after actual members, but refuses a comma in an otherwise empty container; serialize rewrites the whole file as pretty JSON, so comments in other keys are
not preserved. Kilo and OpenCode participate in the implicit owned-catalog fan-out; unowned, removed or hand-edited blocks are never claimed or overwritten. Remote admission uses
the same `{env:OPENCODEX_KILO_API_KEY}` / `x-opencodex-api-key` rule as OpenCode. OpenCode refuses an unset `{env:…}` reference before sending (#9069), so the callers that resolve the destination from the serving process's own admission policy, `exportContextOf` (managed integration and refresh) and `/api/client-config`, set `keylessInference` whenever `shouldInjectApiAuthHeader` is false (the enabled unauthenticated loopback listener, or a plain loopback bind, #9293), and the export then writes the non-secret `opencodex-loopback` placeholder as `apiKey` in both generations; never a loopback URL alone (an SSH forward to an authenticated listener has one too), so the CLI-built `ocx export --client opencode` and the launcher, which pair a probed endpoint with saved config, keep the reference.
All candidate files are inspected through the no-follow, bounded parser before status or
any operation that adds or replaces a block. If another candidate defines
`provider.opencodex`, status reports a conflict with every competing path in
`conflictPaths`; preview/apply/overwrite refuse and name the selected and competing
paths. An unsafe or unparseable candidate also blocks those writes. Disable instead
classifies the recorded target and removes only a still-owned, unchanged block; a competing
or unparseable off-target candidate remains untouched. Status retains the candidate issue,
the recorded owner, and the unsafe candidate's path so the dashboard can offer Disable
only when that issue is off-target. When the recorded file holds no block any more, such a candidate does [stop a disable](integration-recovery.md#entries-the-user-removed), because the block can have been moved there. Restore uses its separate journal and drift checks.
Apply scans the candidates again after its selected-file compare and before snapshot capture,
so a competing file introduced during planning is refused before commit.

Because that resolution depends on which candidates EXIST, a candidate created after
apply can win discovery while the owned file still holds the block. The registry's
opt-in `bindsDriftedRecord` seam covers exactly that case: while the recorded path is
still one of Kilo's own candidates under the current env and home, reads and mutations
stay bound to the recorded file (status reports it, disable removes the block from it,
and both restore paths act on the journaled file instead of refusing) and priority
discovery resumes only once the record is dropped. A record from a
different home never binds, preserving the audit contract that a record for one home
cannot authorize a write to another.

Restore of a journaled candidate stays legal while that file is the current owner, and
while no record owns the client (undoing the disable that dropped the record). It is
refused, by both direct restore and preview, when a different Kilo candidate currently
holds the single ownership record. Committing the older row's prior record would point
ownership back at the old file and leave the active block on disk with nothing to
disable it.

## Command Code

Command Code owns one block in `~/.commandcode/providers.json`. Shipped `command-code@1.66.0`
resolves `env.HOME ?? env.USERPROFILE` plus that path with no relocation variable, so
`commandCodeHomeDir` takes no override. On Windows, `commandCodeUserHome` resolves the default home as `HOME ?? USERPROFILE` (non-blank and Windows-absolute) to match the client, preserving an injected home (tests or writer `input.home`). Reader `e.provider ?? e.providers` prefers singular:
`commandCodeProviderRoot` mirrors that against the target and writes under the existing root
(singular for fresh files); both roots are in `CLIENT_MANAGED_PATHS` so Disable removes either.
Uses keyless `apiKey: false`; no service-token is read. The vendor credential store, `commandCodeAuthPath` (`~/.commandcode/auth.json`), is NEVER written: it is shared with real logins and other providers' tokens, so apply/overwrite/refresh/disable leave it untouched and the desktop user signs in themselves. The export names the path only so callers and tests can assert it is left alone. Contract: tests/clients/command-code-client-contract.test.ts.
`src/cli/integrations.ts` pins Command Code restore requests to `/api/client-integrations/commandcode/restore` and its `/preview` path, including fingerprint-bound calls through `src/cli/integration-preview.ts`. The path supplies the fixed client; a conflicting body identity is refused. Old servers reject these paths, and scoped CLI calls neither follow redirects nor retry a generic endpoint. The management restore and restore-preview endpoints validate this optional identity against the journal before profile delegation or mutation; invalid identities return 400, absent root operations 404, and different clients 409. Generic calls without the field retain their existing restore semantics. Client-specific restore rejects client/profile selector overrides. tests/server/management-integration-routes.test.ts and tests/cli/cli-integration-preview.test.ts cover the binding and unchanged state on refusal.

## Cline paired files

Cline CLI uses `providers.json` for connection settings and sibling `models.json` for its
catalog. `src/integrations/cline-document.ts` separates native documents from raw-byte snapshot
bundles; `src/integrations/cline-io.ts` projects both files onto the existing writer/journal.
Only each file's `providers.opencodex` entry is owned. Schema envelopes and the user's default
provider remain user-owned. Cline's selected model and update timestamp can change during normal
use; refresh preserves a selection only while its model remains routed. Connection fields and
catalog membership remain protected.

Each file replacement is atomic; the pair is recoverable, not simultaneously visible. Stop Cline
before explicit enable/sync/disable/restore and restart afterward. Unattended refresh excludes
Cline. A private pending record precedes replacement and survives partial failure. Read-only
status reports an unfinished pair as unsafe; explicit mutation recovers only unchanged original
or intended bytes and compatible ownership. A journaled pair must match both intended files and
final ownership before pending cleanup. Foreign edits retain the pending evidence and refuse.
Undo restores both original byte strings, including individual file absence; drift requires the
existing explicit confirmation. The journal endpoint evaluates Undo against the same pair.

Recovery reads commit history and ownership through strict store methods. Unreadable or malformed
metadata is uncertainty, never evidence that a transaction did not commit. Pending records validate
complete ownership, exact Cline paths and result fingerprints before either native file is replaced.
Native pair writes replace the named directory entries without following final symlinks. A symlink
present at validation is refused, and one exchanged into place during a mutation is refused rather
than redirecting OpenCodex's write outside Cline's settings directory.

Routed `ocx claude` launches apply opt-in `claudeCode.subagentModelForce` via independent user-wins defaults for `CLAUDE_CODE_SUBAGENT_MODEL` and `CLAUDE_CODE_SUBAGENT_MODEL_FORCE`. Native launches add neither; plain Claude and persistent settings remain unchanged. Claude Code 2.1.257+ implements force, excluding forks and inherit-model skills; main and small-fast models remain separate.
