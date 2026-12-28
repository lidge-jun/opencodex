# Overview

Management provider-validation calls use the [shared relative send-path validation](config.md#provider-relative-send-paths) before persistence.
Native steering follows [the shared WebSocket contract](transports/streaming-health.md#experimental-native-mid-turn-steering); this surface's defaults remain unchanged.

The dashboard's compile-checked locale catalogs include Vietnamese. Locale registration, browser
detection, Compatibility Lab labels, status descriptions, and locale-sensitive quota formatting
advance together under the `gui/` catalog parity contract.

The configuration-only [plaintext V2 contract](subagents.md#plaintext-v2-agent-messages)
is scoped to canonical ChatGPT Responses forwarding; other source-area behavior described here is unchanged.

Shared parsing and streaming follow the [request-copy](transports/byte-accounting.md#request-copy-accounting) and [stream-buffer accounting](transports/byte-accounting.md#stream-buffer-accounting) contracts.

## Product boundary

opencodex is a local proxy for Codex. It does not patch Codex binaries. It changes local Codex
state by writing root routing keys and a model catalog — a provider table only in the
API-auth-header form described in [`config.md`](config.md) —
then serves the Responses data plane:

```text
Codex CLI / TUI / App / SDK
  -> http://127.0.0.1:<port>/v1/responses
  -> opencodex routing + adapter bridge
  -> upstream provider
```

Responses is the primary surface. The same listener also answers Anthropic-shaped `/v1/messages`
and OpenAI-shaped `/v1/chat/completions`. On the routed path those are inbound translations onto the
same routing and adapter bridge rather than separate products; `/v1/messages` additionally has a
native Anthropic passthrough branch that forwards without translation. The Live/Realtime surface is
different in kind — it resolves an OpenAI/ChatGPT relay and forwards to it directly, without the
adapter bridge.

`app/` contains the native macOS WidgetKit extension bundled into the Tauri desktop app.
`MenuBarCore` is its snapshot model/formatting layer; the desktop shell writes the
privacy-safe snapshot that the widget reads without network access. It is a client of
the management API, not part of the proxy — it adds no endpoint and changes no routing.
Treat it the way you treat `gui/`: it may consume what `src/` already exposes,
and a change that requires a new endpoint is a change to the proxy first.
Its persisted display contract is owned by `src/companion/`.

The default install keeps native OpenAI/ChatGPT passthrough working through one option-aware
`openai` provider. Pool is the default and selects across main plus added accounts; Direct uses only
the current caller/main login. `openai-apikey` explicitly selects API-key transport, and the two
credential routes never fall through into one another. Built-in provider presets include Anthropic,
Google, Azure, Neuralwatt Cloud, Tencent Cloud Coding Plan, SiliconFlow, and separate Volcengine Ark
pay-as-you-go, Coding Plan, and Agent Plan endpoints. Crusoe Serverless Inference is a fixed-host
API-key preset with registry-owned authenticated model discovery. Additional
providers are routed by explicit `provider/model`, provider model lists, or the configured
`defaultProvider`.

Native model retirement changes the advertised catalog and model-specific quota support; it
preserves saved user model selections and historical usage. See the bounded
[catalog policy](catalog.md#shared-catalog) and [legacy settings contract](config.md#config-surface).

> Decision record: [ADR-0001](decisions/ADR-0001-product-boundary.md)

## Local state

`~/.opencodex/` is the default state root and `OPENCODEX_HOME` overrides it; the GUI and the
installed service resolve it the same way (`src/config.ts`). Ownership inside that root is tracked
by the uninstall manifest in `src/lib/config-ownership.ts`, which starts from a declared path list
and grows as opencodex claims further paths at runtime — so the manifest, not this table, is what
bounds uninstall. Newly generated recovery backups follow the [backup ownership contract](config.md#restore)
without suppressing recovery when registration is unavailable. This table groups state by purpose; it is not an exhaustive file list, and
derived files such as `auth.json.pre-multiauth` are covered by the group they belong to.

`$CODEX_HOME` is a separate root with a separate owner, and opencodex writes there too: removing the
opencodex state root does not undo those writes. Putting native Codex back is the job of
`ocx restore`/`eject` and the injection journal, not of deleting a directory.

| Path | Owner | Notes |
| --- | --- | --- |
| `~/.opencodex/config.json` | opencodex | Init creates via private temp plus no-replace hard link; dashboard and explicit updates use atomic replacement. |
| `~/.opencodex/state-manifest.json` | opencodex | Format, kind and rollback rule of each store as of the last start. The full store list is in [`state-formats.md`](state-formats.md). |
| `~/.opencodex/auth.json` | opencodex | OAuth tokens; not committed. Multiauth shape: `provider -> { activeAccountId, accounts[] }` (legacy single-credential values normalize on load; a one-time `auth.json.pre-multiauth` backup guards downgrades). ChatGPT scratch OAuth stays separate from the Codex account store. Logout, account deletion and provider deletion remove that provider from it and delete the file once empty; failed updates warn without becoming fatal. For multi-slot providers, credentials without `accountId`/email replace the active slot on a normal login; an explicit add-account login preserves the prior slot and appends a distinct one. Single-slot providers such as ChatGPT remain replacement-only. |
| `~/.opencodex/codex-accounts.json` | opencodex | Hardened main-plus-added credential store used by `openai` in Pool mode. |
| `~/.opencodex/catalog-backup.json` | opencodex | One-time pristine Codex catalog backup for restore; per-catalog copies are hashed variants (see [`catalog.md`](catalog.md)). |
| `~/.opencodex/usage.jsonl` | opencodex | Append-only request usage log (0o600); request metadata + token counts only, never prompts or auth. |
| `~/.opencodex/ocx.pid`, `runtime-port.json`, `system-env-port` | opencodex runtime | Live process identity and the port a client should reach; rewritten on start. `runtime-port.json` also carries the protected per-process listener-attestation key used before CLI diagnostics attach a management bearer. |
| `~/.opencodex/codex-runtime.json`, `codex-runtime-clamp.json` | opencodex Codex runtime | Selected Codex executable/version state and effort-clamp diagnostics. Not process identity: these persist a resolved choice and a diagnostic, so losing them changes behavior until re-resolved. |
| `~/.opencodex/service-state.json`, `service.log`, `service-api-token`, `opencodex-service-launcher.vbs`, `opencodex-service-task.xml`, `opencodex-service.cmd`, `winsw`, `tray-state.json`, `tray-heartbeat.json`, `opencodex-tray.ps1`, `opencodex-tray-*.ico`, `update-job.json` | opencodex operators | Installed-service, Windows tray, and self-update artifacts and bookkeeping. The update record carries its worker PID so a dead worker recovers instead of blocking later runs. |
| `~/.opencodex/responses-state.json`, `responses-state-spill/`, `usage-debug.jsonl`, `crash.log`, `artifacts/` | opencodex diagnostics and artifacts | Bounded caches, diagnostics, and generated image/video artifacts served locally. The spill directory holds continuation state demoted out of the in-memory cap and is bounded in aggregate, not only per file. |
| `~/.opencodex/codex-shim.json`, `*.lock`, `kimi-device-id`, `mimo-client-id`, `.star-prompted` | opencodex bookkeeping | Shim restore obligations, cross-process locks, per-install client identifiers, one-shot UI flags. |
| `~/.opencodex/.opencodex-owner.json`, `.opencodex-uninstall.json`, `.opencodex-uninstall.lock` | opencodex | Ownership marker, the manifest that bounds what uninstall may remove, and the lock that serializes manifest updates. All live in the OpenCodex state root, not in `$CODEX_HOME`. |
| `$CODEX_HOME/config.toml` | Codex, edited by opencodex | Active provider and provider table. |
| `$CODEX_HOME/opencodex.config.toml` | opencodex | Optional profile for explicit Codex opt-in. |
| `$CODEX_HOME/opencodex-catalog.json` | opencodex | Shared native+routed model catalog. |
| `$CODEX_HOME/opencodex-journal.json` | opencodex | Injection journal used by restore to strip only marker-owned values while preserving later user edits. |
| `$CODEX_HOME/models_cache.json` | Codex, invalidated by opencodex | Cache invalidated after model/catalog changes. |
| `dist/`, `gui/dist/`, `node_modules/` | generated | Build output/dependencies. |

OrcaRouter login returns credentials for storage only after bounded response ingestion and payload
validation. The shared reader's cancellation contract and the login-specific byte/deadline limits
are defined in [bounded response ingestion](transports/inventory.md#bounded-response-ingestion-and-orcarouter-login).

## Non-negotiable invariants

- **INV-COMPANION-01** — Timeline model rows and available ids merge historical pool providers
  under their base provider, while account grouping keeps separate labels. A legacy
  account-qualified model filter selects the entire merged row; hiding a base provider removes
  all its accounts, and hiding a raw provider removes that account's attributions.
  Enforced by `tests/usage/usage-timeline.test.ts`.
- **INV-COMPANION-02** — Loaded and updated companion model selections normalize older
  account-qualified ids to canonical timeline ids and deduplicate them.
  Enforced by `tests/server/companion-settings.test.ts`.

Each invariant carries a stable id. A bound invariant names one test, and that test names the id
back, so deleting or renaming the test fails `bun run structure:check` instead of quietly unbinding the
rule. The binding proves the test EXISTS and is claimed; it does not prove the assertions inside it
still cover the rule, which is a judgement only review makes.

- **INV-WS-01** — `websockets` defaults to `false`; only `true` advertises `supports_websockets`.
  Enforced by `tests/codex-integration/codex-catalog.test.ts`.
- **INV-TOML-01** — Root TOML keys such as `model_provider` and `model_catalog_json` must stay
  before any table.
  Enforced by `tests/codex-integration/codex-inject.test.ts`.
- **INV-OPENAI-01** — OpenAI has one `openai` Codex-login provider with Pool(default)/Direct modes
  and a separate `openai-apikey`; see [`openai-tiers.md`](providers/openai-tiers.md).
  Enforced by `tests/adapters/openai/openai-provider-option.test.ts`.
- **INV-AGENT-01** — Codex `spawn_agent` visibility depends on the first sixteen featured catalog
  entries (`MAX_SUBAGENT_MODELS`).
  Enforced by `tests/codex-integration/catalog-full-picker-order.test.ts`.
- **INV-AUTH-01** — The management plane (`/api/*`) and the data plane (`/v1/*`) never share an
  admission credential.
  Enforced by `tests/server/server-management-auth.test.ts`.
- **INV-LAB-01** — The protected core entrypoints carry no load-time import chain into optional
  Lab code (static, side-effect, and re-export edges are walked transitively) and never name
  Lab even in a direct dynamic import; deferred lazy edges through non-Lab modules behind
  activation checks are the sanctioned pattern. Gated Lab activation also stays synchronous
  until `startServer` returns; see [`compatibility-lab.md`](adapters/compatibility-lab.md).
  Enforced by `tests/lab/core-lab-boundary.test.ts`.
- **INV-LAYER-01** — The `src/` static value-import graph only gets less cyclic. Every module still
  on a cycle is listed in `tests/fixtures/import-cycle-baseline.json`; a module outside it joining a
  cycle fails, and a listed module that leaves every cycle has to be dropped with
  `bun scripts/import-cycles.ts --update`, which never adds one. `src/config.ts` and the core
  request-path entrypoints sit on no cycle at all. Type-only imports and dynamic `import()` form no
  edge, so deferring an edge behind `import()` is a sanctioned way to break a loop (issue #6386).
  Bun parses the declarations and resolves local file and directory imports, preserving compact
  syntax, erased type-only specifiers, and the runtime's TypeScript index-file precedence. The
  scanner canonicalizes the root so symlinked roots and resolved imports share graph identities.
  Enforced by `tests/ci-workflows/import-cycle-ratchet.test.ts`.
- **INV-RESTORE-01** — `ocx restore` restores native Codex from the pristine catalog with
  retired bare/account-qualified native rows omitted from the output; the original backup stays
  unchanged. The service-stop and uninstall paths of the same promise are covered
  separately in `tests/cli/restore-completes-shared-teardown.test.ts` and are not bound to this id.
  Enforced by `tests/codex-integration/codex-catalog-restore.test.ts`.
- **INV-RESTORE-02** — Restore never reverts a `config.toml` change made after injection: every
  stop, recovery and disconnect path removes only OpenCodex's own keys, a whole saved original is
  replayed only over the byte-identical injected file, and a write that lands before the final
  pre-rename comparison is refused, never overwritten (one landing between that comparison and the
  rename is not detectable); see [codex-home.md](codex-home.md#codex-home).
  Enforced by `tests/codex-integration/codex-restore-later-edits.test.ts`.
- **INV-TESTS-01** — `tests/` is organised by domain (`tests/<domain>/`, mirroring `src/`).
  `tests/test-layout.test.ts` holds the list of domain directories and rejects a test at the root,
  in an unknown or deeper directory, under `tests/helpers/` or `tests/fixtures/`, or with a file
  name used in another domain. No list names individual test files, so files can merge and move
  freely inside the convention. Source-oracle tests reach the repository through
  `tests/helpers/repo-root.ts`, never `import.meta.dir + "/.."`.
  Enforced by `tests/test-layout.test.ts`.
- **INV-START-01** — `ocx start` never answers a busy preferred port by starting on another one. It
  identifies the holder first and stops either way: refused as a duplicate when an opencodex answers
  there, reported as an unidentified holder otherwise. A configured `port: 0` still asks the OS for a
  port, and an explicit `--port` still waits for its pin instead of hopping.
  Enforced by `tests/cli/cli-dispatch.test.ts`.
- **INV-START-02** — A sibling instance (`ocx start --port <other>` beside a live proxy, see
  [`codex-home.md`](codex-home.md#codex-home)) never writes, restores or reverts the shared client
  routing: not at startup, not in its own exit cleanup, and not through an `ocx stop` of its runtime.
  Enforced by `tests/cli/cli-start-journal-order.test.ts`.
- **INV-WRITER-01** — One process owns an `OPENCODEX_HOME` as its writer. The lock in `home-lease.sqlite`
  decides, never `home-lease.json`, and a process superseded by a higher writer epoch cannot commit
  ([Home Lease](home-lease.md)).
  Enforced by `tests/lib/home-lease.test.ts`.
- **INV-FENCE-01** — A proxy fenced by the package-tree guard stays discoverable by attested identity:
  `/healthz` keeps answering the local attestation challenge, and liveness accepts the fenced 503
  only for opted-in callers and only with a proof from the pid and port this home's runtime record
  names. An unattested fenced body is never identity.
  Enforced by `tests/server/proxy-liveness-package-tree-fence.test.ts`.
- **INV-RESEND-01** — One vocabulary states how far a failed request got, why it failed, and whether
  it may be sent again. The rosters are declared in the import-free `src/usage/telemetry-contract.ts`
  so the dashboard can name their members, and `src/lib/request-failure-model.ts` re-exports them and
  owns the decision. Once the caller has observed output or an externally visible effect, no cause
  automatically permits a resend, and a cause whose upstream execution state is unknown is not made
  replayable by having budget left. A refusal names which of the three refusals it is. The decision is
  derived from per-stage and per-cause facts rather than written out as a stage-by-cause matrix, so a
  new member cannot leave a stale cell.
  Enforced by `tests/lib/failure-stage-model.test.ts`.
- **INV-ATTRIBUTION-01** — `src/lib/request-failure-attribution.ts` derives the persisted failure
  stage and cause from closed recorder facts only, never from `errorCode` or `upstreamError`, which
  are assembled partly from upstream text. An unknown upstream execution state is attributed to a
  cause that refuses an automatic resend rather than to one that permits it, and the resend verdict
  the pair implies is computed at read time and never persisted.
  A proxy replay refusal is one such fact: the deferred HTTP logger in `src/server/relay.ts` and
  the client WebSocket handler in `src/server/index/websocket-handler.ts` read the in-process
  `isReplayRefusalResponse` marker and pass a synthetic `transport-ambiguous` cause
  hint, so an `upstream_reset_replay_refused` response is never attributed as a
  provider rate limit. Combo failure rebuilds carry the marker and stamp the adopted child
  attempt before finalization; refusal-like provider text alone cannot establish it.
  Enforced by `tests/lib/failure-attribution.test.ts`.
- **INV-RESEND-02** — One logical request holds one operator-granted replacement for an ambiguous
  failure, however many stages ask for it. `src/lib/request-resend-gate.ts` is the only place
  that override is applied, it claims the grant at the moment it authorises rather than earlier,
  and a stage the caller observed something at refuses without spending it. The grant never
  widens a send budget: an authorised replacement still has to fit the allowance the leg already
  had. The ceiling is the request's, not the asking leg's: a leg reads its number from the
  provider row it is currently running against, rotation, refresh, transport resolution and each
  combo target reassign that row, so the request keeps the smallest ceiling any leg presented and
  a more permissive row arriving later buys nothing.
  Enforced by `tests/lib/ambiguous-resend-gate.test.ts`.
- **INV-CHAT-01** — One developer-role policy governs the translated Chat wire and every document
  that describes it. `foldDeveloperRoleToSystem` unset and `true` send `system`, `false` sends
  `developer`, and the message never leaves the slot it arrived in. The documented sentence is
  built from the role the adapter serializes rather than written out again, and the translated
  pages are compared against their English source, so a changed default fails a check instead of
  leaving two documents to disagree; see [`chat-compat.md`](providers/chat-compat.md).
  Enforced by `tests/ci-workflows/docs-developer-role-policy.test.ts`.
- **INV-DESKTOP-01** — Where the desktop app has a usable tray, only the tray's Quit ends it:
  closing the window and the platform's quit gesture hide, which on macOS needs the default menu's
  predefined Quit replaced because it raises no cancellable event. Every ending drains first — the
  tray's Quit, an update's coordinated restart, and a window close on a session with no tray all
  hold the exit, stop the app-owned runtime through the management stop, and treat only an observed
  child exit or a refused connection as proof it stopped. The stop is the bundled `ocx stop --json`,
  accepted only on exit 0 with the runtime reported down. Ownership is re-established from the pid
  the endpoint reports rather than carried in a flag, a drain that does not complete is recorded as
  failed rather than drained — which a quit tolerates and a coordinated restart refuses — and an
  update installs only after the runtime it is replacing is confirmed stopped. No shell file kills
  the child, a runtime this app did not start is never stopped, and a quit that lands while one is
  being started or stopped is deferred rather than lost;
  see [`desktop-shell.md`](desktop-shell.md).
  Enforced by `tests/clients/desktop-exit-ownership.test.ts`.
- **INV-DESKTOP-02** — Tray availability is an answer from the session, not the tray backend's
  construction result and not the watcher's mere existence: the shell asks whether
  `org.kde.StatusNotifierWatcher` reports a host registered, and reads an unanswerable probe the
  same way as an unregistered one. Linux assumes no tray until the probe answers, and the verdict is
  published only once an icon exists, so a tray that fails to build is a session without one. Where
  there is none, no icon is claimed, the window is shown on launch whatever the launch origin, and
  closing it quits through the same drain; see [`desktop-shell.md`](desktop-shell.md).
  Enforced by `tests/clients/desktop-tray-availability.test.ts`.
- **INV-PICKER-01** — The Claude Desktop picker never terminates `claude.ai` TLS while a replaced
  picker certificate may still be trusted. When predecessor untrust fails, is deferred, or its
  record is unreadable, startup builds no picker and adds no trust; if a picker profile is applied,
  a blind-only CONNECT relay serves the profile's recorded egress port so Desktop stays connected,
  and the profile row, previous selection and retry intent are left in place; see
  [`claude-desktop.md`](clients/claude-desktop.md).
  Enforced by `tests/claude-integration/claude-picker-runtime.test.ts`.
- **INV-PICKER-02** — A startup rotation records the outgoing picker certificate's public PEM and
  fingerprints (no key material) before replacing `ca.pem`, and removes that record only after a
  confirmed keychain untrust, so a later process retries it; a controller enable refuses while it
  exists; see [`claude-desktop.md`](clients/claude-desktop.md).
  Enforced by `tests/claude-integration/claude-picker-recovery.test.ts`.
- **INV-CLIPICKER-01** — The intercept adds opencodex rows to the Claude Code CLI's `cc` model
  catalog only for a CLI-classified User-Agent with `claudeCode.cliFirstParty` on, advertises only
  Desktop 3P aliases the registry decodes, and relays the upstream bytes unchanged on any failure;
  see [`runtime.md`](runtime.md).
  Enforced by `tests/claude-integration/claude-cli-picker.test.ts`.

CI enumerates that domain layout through `scripts/ci/run-bun-test-batches.sh`. Its default general
scope and 12-file/120-second process shape leave the storage-policy and api-usage tests, which the
Linux `gates` job runs, out of the general shards. The manual Windows matrix selects all-file scope and overrides the
process shape to six files and 480 seconds, so batching changes process size without changing the
platform suite's file set. macOS shards select 1/4, 2/4, 3/4 and 4/4; control selects 1/1, all in twelve-file, one-worker
batches bounded to 300 seconds, with dedicated worker-heavy families kept singleton. These
dedicated batch steps set `OCX_TEST_NO_QUEUE=1`: their sequential
processes are one logical runner, while each process still installs its own isolated home and test
guards. The workflow contract and process bounds live in
[`ops/cross-platform-ci.md`](ops/cross-platform-ci.md).

`structure/manifest.json`, with the per-tier doc files it lists, declares both source-review coverage
and cross-cutting contract authority.
`scripts/structure-ssot.ts` validates that topology, and generated `structure/INDEX.md` publishes it.
The [structure rules](AGENTS.md#the-source-to-doc-map) define when review requires a content edit;
contract authority never reduces the source map's many-to-many review fan-out.

Two invariants are stated here without a binding, and `grace.unboundInvariants` in
[`manifest.json`](manifest.json) carries the reason for each. They are true statements about the system;
no test in this repository currently pins them, and saying so is more useful than naming a test that
would pass while the rule was violated.

- **INV-HOME-01** — `CODEX_HOME` wins over `~/.codex` when present and valid.
- **INV-SLUG-01** — Routed model slugs use `provider/model`.

Codex plan exclusions constrain automatic pool selection without deleting credentials; [account-policy reasons](providers/openai-accounts.md#automatic-pool-plan-exclusions) remain distinct from health and pause.

Connected CLI usage follows the [client-scoped hub usage contract](dashboard-and-usage.md#usage-accounting); local management and account data remain separate.

The shared atomic replacement publisher also identifies explicit Remote Workspace file writes as `remote-workspace`; its isolated owner and support limits are documented in [Remote Workspace](remote-workspace.md).

Remote Workspace uses a separate, explicitly enabled server surface with structural WebSocket callbacks and awaited per-server cleanup; [its contract](remote-workspace.md) owns that integration.

Usage consumers preserve positive incomplete-history metadata as specified in [usage accounting](dashboard-and-usage.md#usage-accounting); readable totals are not represented as a complete ledger.

Listener startup diagnostics follow [the runtime lifecycle contract](runtime.md#lifecycle); malformed optional listener blocks follow [config loading](config.md#config-surface).
The management quota DTO keeps Combo editing aligned with scoped inference evidence;
see [Combo editor routing quota](dashboard-and-usage.md#combo-editor-routing-quota).

Codex pool settings and their consumers follow the [reset-first ordering contract](providers/openai-accounts.md#reset-first-account-ordering), including independent-quota fallback, preserved affinity, strategy-specific threshold summaries, and shared short-observation freshness for switch warnings.

Optional Codex transport-hint suppression is scoped to canonical Responses client output;
its defaults and exclusions are owned by [Responses transport](transports/responses.md).

Raw reasoning content and provider-authored summaries remain distinct on the Responses wire. See [reasoning presentation](providers/chat-compat.md).

Connected-browser pairing and dashboard failure meanings follow the [management UI contract](dashboard-and-usage.md#dashboard-surfaces); machine enrollment alone does not authenticate a browser.

Native-main reauthentication keeps its existing polling cadence when a non-2xx status races with retryable cancellation for the same owned flow; the [dashboard flow-ownership contract](dashboard-and-usage.md#dashboard-surfaces) defines terminal release and completion notification.

Cline CLI is a managed file integration: its provider settings and catalog share one recoverable journal operation. The [paired-file contract](clients/integrations.md#cline-paired-files) defines its stop/restart requirement.
Pool quota producers and account commands follow the [bounded raw-observation contract](providers/openai-accounts.md#bounded-pool-quota-observations), separate from the latest display snapshot and capacity estimates.

Account quota surfaces use [safe probe diagnostics](transports/inventory.md#account-quota-failure-diagnostics) separately from quota validity, credential health and routing authority.

Translated Chat request construction uses the [inline-image budget](transports/streaming-health.md#translated-chat-inline-image-budget); the shared normalizer counts retained bytes even when a wire-specific drop callback keeps the image attached, rejects inputs above the safe decoded-pixel ceiling, caps native decode work process-wide, and stops queued work when the request is cancelled.

The [explicit model-capability contract](config.md#explicit-per-model-capability-declarations) preserves operator declarations through provider storage and catalog capture; it does not infer upstream capability or change this surface's routing behavior.

Provider-scoped approval reviewer settings are projected by the [catalog owner](catalog.md#provider-scoped-approval-reviewer); this surface retains its existing routing, transport and account-selection behavior.

Shared response-log retention and native SSE inspection pacing follow the [bounded inspection contract](transports/byte-accounting.md#response-log-inspection); other subsystem behavior remains unchanged.

Native steering generation overrides, explicit public-API eligibility and the consent-gated wire probe follow the [shared control contract](transports/streaming-health.md#steering-settings-public-api-and-diagnostic-probe); this owner does not change routing or execute diagnostic tools.

Dashboard Fast-row persistence and client refresh follow the [Fast selector rows setting contract](gui-and-management-api.md#fast-selector-rows-setting).

Codex compaction can select a request-local model through the
[existing Responses handlers](transports/responses-failover.md#compaction-routing-overrides) for the configured
manual and automatic triggers, while subsequent turns keep their conversation settings. The optional [ongoing priority failback](providers/openai-accounts.md#ongoing-priority-failback) is distinct from default cache affinity and changes no credential-eligibility boundary. Only explicit `reasoningRetention.enabled: true` (advanced, default off) makes routed v1/v2 compaction use `src/responses/reasoning-retention.ts` to keep readable reasoning out of the summarizer: text within the smaller of 20% of the compacting window and 100000 estimated tokens (both configurable) returns as exact historical context after a readable summary succeeds; an unknown window uses the absolute cap. Overflow is archived under the resolved OpenCodex home with a path notice. Native compact and opaque compaction output retain their original protocols.

- **INV-MESSAGES-SSE-01** — Messages SSE contains data only after a completed eligible first-field error declaration. Other blocks retain exact bytes and logical enqueue timing, including later error declarations.
  Enforced by `tests/server/messages-sse-error-filter.test.ts`.

- **INV-LINK-CHILD-01** — `native/ocx-child` and the TypeScript Link modules agree byte for byte on data/management route admission, `Host`/`Origin` and smuggling rejection, caller credential stripping, `link-relay-auth` v2 HMAC proofs, OCX-6 `appliedCodexSettingsDigest`, and `#1798`-resilient offline journal attach/detach.
  Enforced by `tests/clients/link-ocx-child-conformance.test.ts`.
- **INV-LINK-CHILD-OPS-01** — A Home without links starts no Child-ops timer and loads no Child-ops host or scheduler (route modules loaded by status, DELETE or policy reads may import `child-policy` statically); the host starts when the link listener owns its socket and stops when it closes.
  Enforced by `tests/lab/link-child-ops-no-timer.test.ts`.
- **INV-LINK-EPHEMERAL-01** — An ephemeral lease link (link.ephemeral/1) is admitted only on the link ingress, by the key fingerprint in its own record; the previous generation's key is refused from the write that replaces it and an expired lease from its expiry instant, and no step of issue, replacement, expiry or sweep runs ssh or writes a tombstone.
  Enforced by `tests/server/link-ephemeral-home.test.ts`.
- **INV-LINK-CODEX-ROUTING-01** — A per-link Codex routing override (link.codex-routing/1) changes only `links.json`: setting, clearing or reading it never runs the Home's Codex injection or writes the Home's config, Codex `config.toml` or settings document, and `GET /v1/link-management/codex-routing` answers only the one unexpired link the admitting key belongs to, never a link a header or query names.
  Enforced by `tests/server/link-codex-routing-home.test.ts`.
