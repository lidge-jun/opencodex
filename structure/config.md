# Config Surface
The [Batch CLI](cli-management.md) accepts either the existing boolean `openaiBatch.enabled` or `openaiBatchAccess` set to `read-only`. Older CLI exports preserve the root key. OAuth reconciliation and live saves merge the two keys as one policy. On load, `sanitizeBatchAccessForLoad` removes conflicting keys before either field can degrade on its own. `validateConfigCandidate` and `saveConfigPreservingClaudeCode` reject conflicting or invalid values before publication. Omitted and empty settings keep live commands off.
Invalid provider `cacheAffinity` hand edits are removed with a provider-scoped warning by `src/config/load-degrade.ts`; candidate writes remain strict and other provider fields survive. See [local timeout policy and OpenCode export](transports/timeouts.md) and default-off [`completeOnMaxOutputTokens`](transports/max-output-completion.md). Pasted GCP JSON persists only as `gcp-sa:<account>` references in one pool transaction in `src/providers/api-keys.ts`; post-commit deletion follows [Vertex credential markers](providers/google.md#vertex-credential-markers). See [LM Studio Chat instruction configuration](providers/lm-studio-chat.md). `codexRoleCapability` in `src/config/schema/config-schema.ts` and `src/types/config.ts` follows the [capability source policy](subagents.md#role-model-auto-assign): only Artificial Analysis supplies measured scores, and the retired `huggingFace` key is ignored.
`src/config/schema/leaf-validators.ts` accepts only boolean `apiKeys[].allowMeteredComboTargets`; malformed entries are dropped rather than promoted. A combo target `provider` may name a configured `codexAccountNamespaces` selector; validation accepts it only with the canonical `openai` forward provider configured (rejecting noncanonical rows) and a bare native OpenAI-family model, resolves duplicate and runtime identity through the shared account namespace owner, and rejects a second selector for the same resolved account while keeping ordinary provider/model duplicates rejected. `src/types/config.ts` and combo validation define optional boolean target `metered`, normalized false when omitted, and optional per-combo `allowMeteredTargets` (default false, literal boolean validation shared by config schema and management API). Explicit consent is required under the [combo runtime contract](runtime.md#request-local-target-compatibility). Optional target `speedTiers` accepts unique `fast` and `ultrafast` values. Config, management and CLI target-file parsing preserve an explicit empty array. A replacement that omits the field from all targets restores automatic speed selection. Model-price overrides follow the [pricing contract](pricing.md). The activation worker advances existing next-reset fields and stores no-replay deadlines separately in `codexQuotaActivationHolds`, keeping strict account policy entries readable on rollback. Live saves rebase deadlines without granting permissions. The first early reservation creates a table in `config-mutation.sqlite` through `src/config/mutation-lock.ts`. At most one claim per quota-history identity and window prevents another early request after a stale older save. Subsequent claims remove expired rows. Each account and window keeps its own valid holds when another entry is malformed. Account removal preserves other accounts’ concurrent updates. See the [quota activation contract](providers/openai-tiers.md#public-provider-contract). `src/types/config.ts` defines `anthropicAccountPool.routes` as ordered model rules. `src/oauth/anthropic-model-routes.ts` validates bounded names, full case-sensitive globs and stored account IDs; `src/config/diagnostics.ts` rejects malformed candidate writes. Load retains a malformed hand edit so unrelated providers survive, while the enabled Anthropic selector refuses it locally before dispatch. Saved rules remain inert when the pool is disabled; affinity is process-local. Request logs use only the rule’s 1-based `route:#<n>` position, never its configured name. `src/cli/hub-disable.ts` removes interdependent hub/loopback/role/hostname settings through `mutatePersistedConfig` and `validateConfigCandidate` in one commit. Top-level deletion intent uses `src/config/rebase-provenance.ts` and authoritative disk provenance in `src/config/live-reconcile.ts` to preserve removed hub bindings through later live saves, `src/config/live-topology.ts` keeps an independent active-topology baseline and merges desired next-start settings into a separate persistence projection, retaining actual socket identity and live hub/client topology during guarded saves and OAuth disk adoption. Client connections and runtimeRole remain one topology unit through connect/disconnect, including fresh disk-only connections. OAuth disk adoption includes disk-only top-level keys. Guarded saves consider a top-level key that exists only on disk when the key has a live baseline, the config has rebase provenance, or the key has an explicit rebase rule (`agyDelegation` has one, so an initial `ocx agy-task` opt-in survives unrelated live saves; see the [task delegation contract](agy-delegation.md#opt-in-configuration-and-consent-boundary)). The whole-config write replaces any remaining disk-only top-level keys. This also preserves the running `codexAuthMethod` while retaining its desired value on disk. Startup and `ocx config validate` report the fixed warning when a malformed raw value falls back to `"auto"`. The validate command forwards only this warning from file diagnostics. Explicit candidate writes reject malformed values. `src/config/api-key-reconcile.ts` merges key rows by stable ID under the existing save lock; either side's revocation defeats stale edits while disjoint names and rotations merge; unchanged live key membership/order adopts persisted ordering. `tests/config/hub-disable-live-save.test.ts` exercises disable followed by live key creation, rename, rotation, unrelated settings and repeated saves. Saved API keys have no immutable enrollment marker; explicit exact-ID revocation preserves all unselected keys.
The WorkBuddy AI account row pins its adapter and origin under the [WorkBuddy contract](providers/workbuddy.md). Passive update preflight applies load-time degradation with warnings suppressed as described in [service and sidecars](ops/service-and-sidecars.md).
JEV `decisionQuotaSignals` and partial `decisionQuotaTiers` use the shared validator and sparse preserve/clear/strategy-switch contract in [loaded advisory quota](providers/jev-decision.md#loaded-advisory-quota); the opt-in JEV `decisionTrustModelProfiles` switch and per-target `costTier` follow the same shared validation and sparse persistence contract described under [JEV decision routing](providers/jev-decision.md); the opt-in JEV `sessionPin` follows the same contract under [session pin](providers/jev-decision.md#session-pin). Native reasoning retention follows [its optional configuration contract](transports/native-reasoning-retention.md#configuration-and-management). Native function-result injection follows [the separate opt-in control contract](transports/streaming-health.md#experimental-native-function-result-injection); this surface does not infer upstream support or alter its defaults.
Native steering follows [the shared WebSocket contract](transports/streaming-health.md#experimental-native-mid-turn-steering); this surface's defaults remain unchanged.
Catalog HTTP acquisition follows the [proxy-routing contract](catalog.md#remote-catalog-http-proxy-routing).
Configuration consumers retain the [refresh-lock ownership boundary](catalog.md#accounts-namespaces-and-pool-rotation); failing to establish a usable matching lock identity does not authorize deleting its path or replacing the refresh callback outcome with a path-probe error. Cooperating lock metadata changes serialize through the existing SQLite mutation transaction; release keeps the descriptor open through identity comparison and any unlink, then closes it. Failed metadata writes remove only a matching owned path after successful coordination; unknown identity, failed probes or unavailable coordination retain the path for stale recovery. Async refresh work holds no metadata transaction.

Explicit Codex CLI installation observation reads only supplied installation paths; it neither discovers nor writes config. See the [read-only observation contract](runtime.md#explicit-codex-cli-installation-observation).

The configuration-only [plaintext V2 contract](subagents.md#plaintext-v2-agent-messages)
is scoped to canonical ChatGPT Responses forwarding; other source-area behavior described here is unchanged. CLI installation inspection reason codes, including Windows deferral, follow the [runtime inspection contract](runtime.md#lifecycle).

Connected-client catalog diagnostics use the [terminal rendering contract](runtime.md#cli-readiness-diagnostics) on the first connection and on every `ocx sync` refresh; stored catalog values are unchanged. The `selectedClients` compatibility field accepts all native and exported route client IDs, including an empty effective selection, while rejecting duplicates. Linked connect and sync derive it from effective route intent and local off-only opt-outs. An explicit provisioning selection persists locally per link with baseline Home client revisions; a Home device write or inherit advances that client revision and clears its initial choice. Home defaults retain their policy knobs. A Home without route intent cannot re-enable a locally opted-out client. Local intent receipts and initial selections contain no credentials or copied Home client configurations. Receipt publication and reads share a 16 MiB bound for the local served roster; local-off records retain a separate 64 KiB bound. A malformed cleanup receipt refuses disconnect, and successful Link cleanup removes common and Home apply receipts before its credential is removed.

Hub management ingress also selects the [local dashboard address](runtime.md#hub-management-dashboard-address) using its configured port. Native main reauthentication follows the [CLI JSON output contract](runtime.md#native-main-reauth-json-output). Provider-ID consent and URL-only recovery follow the [custom routing contract](codex-provider-routing.md).

The Codex restart command follows the [CLI restart scope contract](runtime.md#cli-codex-restart-scope).

`src/cli/account-orca-import.ts` exposes an explicit-source, preview-first local import command. Apply adds pool configuration under the shared mutation lock;
the [source-owned credential contract](codex-home.md#orca-source-owned-account-import) governs deduplication and credential storage separately from Codex config injection. See [permanent refusal auto-pause](account-auto-pause.md).

## Config surface
Upload-reduction options follow [their contract](transports/upload-reduction.md). `src/config/persist-unlocked.ts` protects late retired disk edits at the common save boundary, inspecting a detached projection of the same bytes while retaining the unprojected raw snapshot for OS-store reference accounting, client-state guards and auto-pause revision normalization. Caller-side projection reuses an eligible exact recovery copy and the once-per-process notice. `src/config/removed-opencode-free.ts` disables retired OpenCode Free provider entries (name, type or preset identity), their model references, and empty dependent combos/profiles on file load. It warns once per process about the upstream 403 gate (#7255), preserves file bytes on load, and restores the standard OpenAI OAuth default when the retired provider was the default. The next explicit configuration save persists this projection and removes the retired entries and dependent references from config.json, like the OpenCode wire upgrades; `src/config/removed-opencode-free-backup.ts` preserves each original disk snapshot through the hardened atomic writer in exclusive mode. The default sibling is `config.json.pre-opencode-free-removal.bak`; a different or non-regular occupant gets a unique timestamped sibling, while an identical independent regular copy is reused only after owner-only verification: the authoritative SID-based owner/protected-DACL verifier on Windows, or mode `0600` and current-uid ownership on POSIX, followed by stable descriptor/path identity and metadata checks. An unprotected occupant is left unchanged and gets a protected exclusive sibling. Matching multiply linked copies receive three bounded 10 ms rechecks per inspection for a publisher to unlink its temp; persistently linked existing files are ineligible for reuse. A newly published copy can remain multiply linked when temporary-name unlink is persistently denied; the accepted cleanup exception still returns the exact, protected published copy and warns about the temporary residue. These rechecks avoid duplicates during short overlaps, but overlapping first loads may leave multiple byte-identical, owner-only copies when a publisher is delayed beyond the budget. Every certified copy and every copy named in a notice holds the exact original bytes with verified owner-only protection; there is no single-copy guarantee. The read-only `verifySecretPathAcl` export in `src/lib/windows-secret-acl.ts` calls the authoritative SID-based verifier directly, without the name-only fast path, hardening or success-memo admission. Newly published copies are owner-only and unclaimed by uninstall. The loader, disk diagnostics and authoritative live-save read share this boundary and retain the exact raw bytes, including BOM and line endings. Passive reads keep only the in-memory projection and create or harden nothing; they emit no notice unless the caller explicitly supplies a read-only diagnostic callback, as the local model listings do. Imported text stays side-effect free. The notice follows the attempt and names the recovery copy through `redactUserPath` with restore instructions, or asks for an immediate manual copy if preservation failed. Backup and cleanup failures warn without paths or secret content and do not abort loading. Healthy targets and unrelated settings remain intact. Retired provider and route aliases are trimmed before reference matching, including role tiers, sidecars, shadow interception and provider review selectors. Desktop assignment pruning repairs each affected family default to its first sorted remaining route or null; healthy defaults and applied markers survive. Depleted source-model allowlists disable their rule, and removing an injection model also removes its effort and native subagent sync. `src/config/live-reconcile.ts` sanitizes its authoritative raw snapshot before Claude hand-edit comparison so unrelated saves cannot resurrect removed references; healthy disk edits still win. Candidate writes retain normal validation. Custom Responses providers may declare independent boolean `supportsNativeCompactionTrigger` and `supportsNativeCompactEndpoint` capabilities in `src/config/schema/leaf-validators.ts`; absence remains off. They do not imply `decodesNativeCompactionBlobs`, official identity, or credential authority; custom native v1 key/local/forward replay enforces the separate blob capability and known serving-identity changes, while OAuth retains routed credential resolution. The native gateway contract and regression are in [Responses transport](transports/responses.md) and `tests/responses/native-compaction-gateway.test.ts`. Retired model targets in global or `claudeCode` overrides of `visionSidecar` and `webSearchSidecar` leave `enabled: false` with healthy sibling settings intact, whether enabled was false, true or omitted. Healthy sidecar targets retain their configured activation state; absent sections retain the normal defaults. Windows recovery reuse always uses the SID-based private-entry policy in `src/lib/windows-owner-acl.ts`. The opt-in `OPENCODEX_ACL_VERIFY_EXISTING=1` hardening paths in `src/lib/windows-secret-acl.ts` retain their single explicit serving-user Full Control ACE fast check; other shapes fall back to the SID policy, synchronously or asynchronously as appropriate. That policy permits retained explicit SYSTEM and Administrators grants, requires protected ownership and serving-user Full Control, and rejects broad, inherited, foreign or unverifiable ACLs. Protection assertions in `tests/config/config-removed-opencode-free.test.ts` use this shared verifier rather than an ACE count. POSIX mode/uid checks remain independent.
`src/types/config.ts` declares optional boolean `omitDisabledNativeModels`; `src/config/schema/config-schema.ts` preserves it on normal and salvaged loads and degrades malformed values to false, matching neighboring catalog opt-ins. Absence and false preserve default visibility. The [catalog contract](catalog.md#shared-catalog) owns omission, native template retention and unchanged direct routing. `src/config/schema/config-schema.ts` validates the optional `preferModelAliasIds` flag as a boolean; malformed disk values disable this raw-list projection without rejecting providers. It defaults off. Custom Responses providers can explicitly enable `preserveResponsesInputItemIds` and `preserveResponsesMessageMetadata`; both default off and accept only booleans. The [replay sanitization contract](transports/responses-wire-shapes.md) keeps ordinary destinations unchanged and preserves xAI custom-call ID repair. `src/config/schema/compaction-recovery.ts` strictly validates opt-in `compactionRecovery`; invalid disk values disable it with a warning, while candidate writes reject them. `src/config/schema/config-schema.ts` keeps the separate `compactionOverflowShrink` opt-in only when it is a boolean; any other disk value leaves it off. The [same-route shrink contract](transports/responses-failover.md) owns its behavior. `src/config/schema/blocked-model-redirects.ts` applies the same read-degrade/write-reject boundary to malformed `blockedModelRedirects` maps. The [failure-only contract](transports/responses-failover.md) leaves provider identity, accounts and client compaction unchanged. Optional `desktopCompatibility: { startOnProxyStart: boolean }` likewise rejects invalid writes and degrades invalid disk values to off; it saves neither certificate consent nor correction mode. Its field-scoped dashboard writer adopts committed state into the live comparison baseline; see [Codex Desktop startup](clients/codex-desktop.md#proxy-startup-preference). `src/cli/config-command.ts` accepts one leading UTF-8 BOM when parsing validate/import input from a file or stdin. JSON syntax and schema validation still run before persistence; BOM characters inside string values remain data. `src/config/schema/subscription-reserve.ts` validates the optional `subscriptionReserve` block. Malformed disk values disable only the reserve and produce a value-free warning. Candidate writes, including `ocx config set`, reject malformed blocks, and the dashboard's `GET /api/config` view includes the configured policy. Only literal `enabled: true` enables the [Claude weekly reserve](clients/claude-desktop.md#native-passthrough-stream-terminals).

`skills.catalog_refresh` in the proxy JSON configuration accepts `per_session` (the runtime default when absent) or `per_turn`. The former retains received skills instructions for a conversation; the latter passes through the current catalog. This is separate from Codex's `skills.include_instructions` TOML switch and does not change the live dashboard probe. See the [Responses snapshot contract](transports/responses.md#responses-httpsse). Optional `reasoningRetention` is advanced and off by default: only explicit boolean `enabled: true` activates it, so omitted/false/malformed and legacy limit-only blocks stay off. When enabled, it accepts `maxContextPercent` (>0, <=100; default 20) and `maxTokens` (positive integer; default 100000), using the smaller limit for [routed v1/v2 compaction](transports/responses-failover.md#compaction-routing-overrides). An unknown context window uses the absolute cap only. Malformed disk values degrade only this block with a value-free warning; candidate writes reject them before the load schema's catch. Absence remains unpersisted, and native/opaque protocols are unchanged.

Google providers may persist `googleToolSchemaPolicy` as `compatible` or `reject-lossy`.
`ocx provider add --google-tool-schema-policy` is one authoring path and is accepted only when the effective adapter is `google`. Omission remains absent in `config.json`; the adapter resolves it to `compatible` in memory. Provider live lifecycle, pacing and public editor CAS are described in [CLI management](cli-management.md#provider-live-operations-and-bounded-editor-input); local auth/path additions retain canonical OpenAI validation before saving.

### OpenCodex home and live process state

`initializePersistedConfigIfMissing` in `src/config.ts` is the create-only path consumed by
`src/cli/init.ts`. The wizard omits `apiKey` for Antigravity ACP, reports an invalid default model by field before publication, and accepts a key or an environment reference for LiteLLM.
The initializer rechecks absence under the config-mutation lock and uses `src/config/initialize.ts` to harden a private
descriptor before writing secret bytes, then links without replacing an occupied destination. Invalid or unsafe entries are preserved.
The initializer never truncates a staged inode or rolls back by unlinking the destination; cleanup
only removes its own temporary name. Unsupported/denied links and incomplete cleanup fail explicitly,
and publication followed by a later failure can leave a complete config or private residue. Ordinary
`saveConfig` replacement behavior remains unchanged. This protects init-time config bytes, not a
foreign winner's ownership under future uninstall; the existing ownership manifest and global CLI
shim preflight keep their separate contracts.

Initial publication diagnostics distinguish required permission-hardening failures from denied
hard-link publication without exposing raw filesystem causes. Both identify `OPENCODEX_HOME`
as the supported-location recovery path; uncertain publication and cleanup warnings remain in
the CLI. The quickstart documents inspection before retry, private-permission requirements,
and fresh-location examples. Diagnostics do not introduce a fallback or alter file I/O ordering.

`src/config/persisted-mutation.ts` owns schema-valid on-disk mutations under the shared lock. Manual Codex selection uses that transaction rather than an inferred whole-config diff. `src/config/live-reconcile.ts` adopts the committed active/pin fields and only their merge baselines; their consumed deletion intent is cleared without consuming unrelated pending deletions. `readConfigForAdmittedMutation` reads current schema-valid persisted authority without starting optional hardening or repairing files. Missing or invalid authority is refused. Admitted writers use it when refreshing disk inputs; `loadConfig()` can start a new optional ACL flight and belongs outside that synchronous phase.
It rechecks the file before committing, retries a changed snapshot up to three times, and
returns unavailable for missing, invalid, or persistently conflicting config. Its one-shot
test seam and the mutation types remain re-exported through `src/config.ts`. Successful, repaired, and salvaged file loads record their source path in the private WeakMap owned by `src/config/rebase-provenance.ts`; defaults and synthetic objects do not acquire it. This metadata is never serialized. Inventory drift cannot turn a file-backed instance into a synthetic discovery writer. Read publication may use the detached policy projection described by the [catalog contract](catalog.md#shared-catalog), without changing the live merge baseline; changing the resolved config home refuses publication.

`src/config/config-dir.ts` owns `OPENCODEX_HOME` expansion and resolution. `src/config/paths.ts` re-exports the resolver and supplies the `config.json` path. A relative home is resolved once per distinct raw environment value, so a later working-directory change cannot
silently move the active installation. The resolver rejects the accidental literal values `undefined` and `./undefined`. With no override it resolves the default home. The test preload provisions and checks an explicit isolated home before running tests. The independent write guard protects real homes in unpreloaded runs. Config reads in `src/config/paths.ts` and `src/config/load-degrade.ts` use NTFS ACLs on Windows and private POSIX modes elsewhere; a POSIX mode is re-applied only when it drifted (`chmodIfDrifted` for the usage, replay and lock writers into the config directory), since an unchanged `chmod` still wakes the local credential observer. Optional directory hardening follows directory symlinks/junctions but skips non-directory or unstatable targets before starting chmod or ACL work. Windows reads omit `chmod` before ACL hardening so repeated loads preserve successful object/freshness observations; external metadata changes still invalidate them. Directory flights keep their existing flush/reap lifecycle, and file/required-write failure policy is unchanged. `tests/windows/windows-config-read-acl-memo.test.ts` covers repeated loads, non-directory and directory-link behavior, external invalidation and POSIX permissions.

`withConfigDirHardeningSettled` in `src/config/paths.ts` admits synchronous mutation after the last unrelated await. Its registry includes the optional config flight, ancestors and retained timeout children; one existing ACL deadline bounds admission, including newly overlapping work. Expiry throws sanitized `WindowsSecretAclSettleTimeoutError` (`ETIMEDOUT`) without running the writer or dropping child cleanup ownership. The final empty-registry check and callback share one turn, with no await in the callback. Intercept/picker CA, token, cleanup, profile and snapshot phases re-enter after trust/discovery awaits. Config saves in `src/server/management/agent-settings-routes.ts`, `src/server/management/agent-feature-routes.ts`, and `src/server/management/config-routes.ts`, Desktop intent/mode commits in `src/server/management/native-integration-routes.ts`, and gateway publication/cleanup in those routes and `src/cli/ensure-desired-integrations.ts` use the same admission. `src/cli/claude-desktop.ts` admits local profile/mode commits and the complete remote-store transaction again after hub download. Lifecycle/config locks are acquired inside admission; refresh re-read, mode/freshness checks, profile and marker publication share one callback. Live setting edits and their save/publication share the admitted synchronous callback; a refused admission leaves both live and durable state untouched. Ordered post-commit phases preserve applied-state warnings or settled compensation, including mode/fingerprint marker refusal and retained CLI intent after incomplete rollback. Synchronous leaf APIs retain their contracts. `tests/claude-integration/claude-config-root-writer-barrier.test.ts` holds parent flights and drives refusal deadlines without sleeps. Lexical/canonical aliases and uncertain identities drain conservatively; removal keeps its separate at-or-below scope and actual-exit requirement. Async local config commands (`src/cli/config-command.ts`, `src/cli/effort.ts`, `src/cli/models.ts`, `src/cli/provider.ts`) admit complete synchronous read/validate/save phases through `withConfigDirHardeningSettled`. Preliminary model selection and client-connection diagnostics use passive observations that cannot publish recovery copies. Final authority and recovery publication are re-read inside admission without starting optional hardening. `src/cli/config-mutation.ts` refuses invalid or unreadable authority, including array/non-object roots rejected before defaults repair, with `CliUsageError`; full-config commands retain fresh-install initialization when the file is absent, while set/unset retain the persisted mutation owner's missing-file refusal. Custom-model removal revalidates the confirmed row by identity and contents while retaining current siblings. Import reads its input and checks its target inside admission. Provider-add credential cleanup shares the synchronous post-save phase and retains its existing post-commit warning. Timeout leaves the mutation database and config untouched and follows existing CLI failure handling. `tests/windows/windows-config-root-async-writers.test.ts` covers held parent flights, deadline refusal, recovery copies, invalid authority and concurrent edits. Codex multi-agent management changes that can resolve a runtime additionally await fresh [selection admission](codex-cli-update.md#worker-realm-and-the-selection-commit-window) before entering this barrier, keep that owner across hardening, and re-evaluate the mode plan inside the synchronous callback; neither ACL wait is inserted into the callback, and refusal leaves the combined mutation untouched. Timer-driven caches under the config root admit their write the same way and build the snapshot inside the callback: the provider account quota cache (`src/providers/account-quota-disk.ts`), the Codex account quota cache (`src/codex/quota.ts`) and the reasoning support cache, while a models.dev refresh admits its publication after the network read (`src/providers/reasoning-metadata.ts`). A timed-out admission skips a best-effort cache write and fails that refresh unpublished, a joined refresh reports the same failure, and a cancel, clear or reset invalidates a write still waiting for admission (#7815; `tests/providers/provider-account-quota-persistence.test.ts`, `tests/codex-integration/reasoning-metadata.test.ts`). The integrations writer (`src/integrations/writer.ts`) runs every coordinated transaction (apply, refresh, overwrite, disable, restore; reached by the catalog fan-out, the Aside sync and profile routes, and integration routes) inside admission on its store root, with the store-lock re-probe in the same callback so no await separates it from the transaction; an admission timeout returns a `write_failed` refusal without a write. An async `revalidate` such as the Aside late confirmation check still runs before admission, so the wait sits between it and the transaction while the writer locks stay held. `disconnectClient` in `src/client/connect.ts` admits each of its two synchronous phases (a timeout before the second leaves the prepared receipt it resumes from), and key rotation admits both remote Desktop credential alignments that precede the hub commit; rollback and post-commit finalization keep their unadmitted paths (`tests/windows/windows-config-root-integration-writers.test.ts`). The CLI also waits once at startup (`src/cli/config-root-startup.ts`, called from `runCli`'s command branch before the version-skew notice and Codex-shim preflight): on Windows it starts the optional config-root flight and drains it with `withConfigDirHardeningSettled(root, () => undefined)` under one ACL deadline, then proceeds even on timeout (`tests/windows/windows-cli-config-root-startup.test.ts`). It skips every command `skipsCodexShimAutoRestore` (`src/cli/preflight-exemptions.ts`) exempts (adding one there also drops this wait), every `internal` and hidden `__*` helper, `start` and `ensure`; for the server and for `ensure`, which the Windows Codex shim runs before every launch, the wait would spend up to one ACL deadline of fixed startup budgets. Residual risk, accepted by owner decision for #7815: (1) only the first write is covered once a later atomic write invalidates the per-process ctime success memo and a later `loadConfig()` starts a new flight; admitted writers stay safe; (2) a fresh install has no directory to wait for, so the first `loadConfig()` after creating it starts a flight while later writers run; (3) a swallowed timeout can leave a retained icacls child running that synchronous writers may overlap; (4) paths that never reach `runCli` (the `start` service logger, the update-restart child, the orchestrated identity probe, the health sentinel, MCP entrypoints) and every excluded command that writes under the root (any command `skipsCodexShimAutoRestore` exempts plus `ensure`, internal and hidden helpers; among them uninstall/remove, sync, orchestrated update, `disconnect --orphaned-token`, codex-shim install/uninstall, `message`, `stop --expect-*`, `lab automation enable|disable`, `lab run`, `lab public import` and `doctor --recover-zero-byte-coordinator --yes`), and `ready`, whose own `runCli` branch runs the Codex-shim restore (which can write `codex-shim.json` and its restore lock under the root) without the wait so the readiness probe gains no icacls latency, keep their previous overlap; (5) the server's synchronous writers (`saveConfig`, persisted mutation, management and GUI session tokens, service secrets, the spend-ledger lease, the link store) stay synchronous and can overlap a flight any `loadConfig()` starts; (6) every eligible CLI run on Windows now waits for one icacls run it previously left unawaited, including the commands Remote Link enrollment runs on a Windows Child over SSH (`link port`, `config show --json`, `connect --link`, `restart`) inside its fixed per-command budget, because the success memo is per process and the compliant-ACL precheck is opt-in (`OPENCODEX_ACL_VERIFY_EXISTING`). The writers #7815 named are admitted: config saves and Desktop 3p publication (#7826), the remote Desktop store through `connect.ts` and `claude-desktop.ts` (#7826, #8532) and the integrations writer (#8532).

`src/config/process-state.ts` derives `ocx.pid` and `runtime-port.json` from that resolved directory. Native Link signal teardown reuses the bounded regular-file runtime reader in `src/client/sync-runtime.ts`; `src/client/stop-native-handoff.ts` reads each candidate teardown receipt without following links and validates its nonce and schema with `src/config/pending-teardown.ts` before checking the current stop owner. Ordinary and connected-client runtimes publish their absolute relaunch command in the runtime record; older records can omit it. Tracked runtime inspection retains an omitted hostname as `undefined` for guarded stop's legacy-record check. A client runtime's optional boolean `clientStopRequested` is valid only together with `clientStopping: true`; `true` records a parent stop request, and `false` records a finished stop with the retained runtime still fenced. The optional `clientStopOwner` binds an active request to a nonce, PID and process creation identity. `clientLinkOwner` records a fingerprint of the serving Link connection, or `null` for a native Hub client. Recovery and rollback follow the [Link shutdown contract](remote-link.md).
It owns their byte-compatible writes, parsing, expected-PID filters, cheap liveness, full OCX command
identity, and snapshot-guarded removal. `RuntimePortState.attestationSecret` and `siblingOfPort` (the live owner's port, written only by a sibling instance) remain optional,
owner-only state and are validated before a record is returned. `src/config.ts` re-exports the same
symbols for compatibility, but new lifecycle-only callers import the process-state leaf directly. `src/config/tracked-runtime-inspection.ts` is the guarded stop's read-only companion probe: it re-runs the same record reads in the same order, answers the start-identity question through the same cache `readPid()` consults, and reports which single check failed as a fixed refusal cause, so an absent, denied, invalid or PID-mismatched record is told apart from a dead, foreign or unverifiable process, and it decides nothing and exposes no path, command line, stderr, or token.

`src/config/mutation-lock.ts` leaves Windows coordination permissions to NTFS ACL hardening. Avoiding Windows `chmod` keeps an otherwise unchanged directory eligible for the ACL memo. POSIX directory and database modes remain owner-only. Replacing config and process-state writes use `src/config/atomic-write.ts`. Normal Windows writes opt into the destination's single ACL timeout recovery attempt; a consumed attempt re-arms after `TIMEOUT_MEMO_REARM_MS` in `src/lib/windows-secret-acl.ts`. Default writers track temporary paths per resolved destination across synchronous, streamed and asynchronous writes. A new write refuses immediately with sanitized `ETIMEDOUT` only while one of that destination's tracked paths has an icacls child retained past its caller's timeout belt and not yet reaped, including across re-arm windows. Healthy overlapping writes proceed, including during ACL hardening or a pause before rename. Refusal consumes no recovery attempt and leaves removal ownership intact; completing one write does not drop another write's retained-child tracking. Both cleanup paths leave that recovery unconsumed. Every admitted attempt still requires a successful harden before secret bytes or publication; non-timeout failures retain their existing fail-closed behavior. `tests/windows/windows-atomic-write-acl-rearm.test.ts` covers all five harden calls, the re-arm boundary, healthy overlap, retained child admission and cleanup. The leaf preserves the shared
process-wide temp sequence, optional synchronous destination validation before each rename attempt, symlink resolution, no-follow entry replacement in externally writable integration directories, real-home test guard, owner manifest, Windows ACL hardening,
scrub-before-unlink failure path, and explicit residual-temp errors. No-follow writes also accept raw bytes and exclusive publication: the same protected descriptor writer checks bigint file identity before and after content, then an atomic hard link refuses any occupied destination and verifies the published identity. Exclusive cleanup never truncates a shared inode or any inode after a link attempt, even if the syscall reports failure; a substituted temporary entry is neither scrubbed nor removed. A caller must not replace it with a local temp-and-rename shortcut. Publication failures in
`src/config/persist-unlocked.ts` and `src/config/live-reconcile.ts` follow the [publication-aware rollback contract](gui-and-management-api.md#durable-provider-patch). `src/config/live-reconcile.ts` adopts committed model discovery, provider selections and disabled selectors together with their scoped live merge baselines. A later manual enable therefore removes the automatic disable instead of having a stale three-way merge restore it. A conflicting discovery can refresh an armed picker from disk only when its choices match the baseline and the rest of the provider inventory still agrees. Unrelated live config baselines are not advanced by that adoption.
With `syncBeforeRename`, synchronous string writes flush the file before replacement on every platform and attempt parent directory sync afterwards on non-Windows systems. Ordinary string writes skip both.

Owner-registry publication first refuses a directory symlink, applies POSIX mode `0700`, and requires `hardenSecretDir` for the locator directory. On Windows the default secret-directory ACL grants the current owner full control before removing inherited and broad-user access, without elevated-stage reader grants. A hardening failure skips this best-effort publication before any pointer is written.
Under the armed test-home guard, `src/config/owner-registry.ts` uses the selected config home when its test override is absent and rejects protected-home destinations before reads, publication or retirement; production keeps the shared default-home registry. See [test state isolation](ops/test-sandbox-cleanup.md).
The experimental [Windows ACL batching option](../docs-site/src/content/docs/troubleshooting/windows-acl-timeouts.md) preserves a separate successful owner grant before combining the two restrictions on a private entry. The default sequence and elevated staging keep their per-step failure handling. Ordering, read-back and repair are in [Windows permission steps](config-ownership.md#windows-permission-steps).
Windows hardening in the atomic writer is applied once per write, not once per harden call. Both calls stay
`required: true` and still fail the write closed, but the pre-rename call resolves through the
`src/lib/windows-secret-acl.ts` success memo: after the content write the writer re-asserts that the
path still resolves to the object its descriptor holds, reads its permissions back, then re-attributes the memo to that same
object so the freshness the data write moved does not read as a replacement. A different or unobservable object, or permissions that are not as promised, retires the memo and the pre-rename call performs the full sequence.

> Decision record: [ADR-0016](decisions/ADR-0016-config-surface.md)

`src/types.ts` is the shape; the load/validate pipeline lives in the split config leaves — schema in `src/config/schema/` (`config-schema.ts`, `leaf-validators.ts`) and replace-path persistence in `src/config/persist-unlocked.ts`, with `src/config.ts` as the compatibility facade — and is not reproduced here. What matters for maintainers is which groups exist and who resolves them:

A schema-invalid top-level JSON value is repairable only when it is a non-array object. On disk reads, `src/config/load-degrade.ts` drops invalid ACP credential and account settings and model entries outside the Gemini and Claude families from the affected provider. It also drops memory phases and subagent fallback entries targeting Antigravity CLI (ACP) and disables a shadow call or managed subagent default sync targeting it. For ACP compaction overrides, load removes the automatic trigger and preserves manual compaction when enabled. It removes per-model chains emptied by this repair so valid sibling chains survive schema validation. Diagnostics report those repairs and leave the file as written. Candidate writes reject invalid ACP provider fields and those active selectors. `PUT /api/settings` checks memory and compaction targets and `PUT /api/injection-model` checks the managed subagent default against provider configuration before publishing changes. The [delegation opt-in](adapters/registry.md#antigravity-acp-delegation-opt-in) changes request handling only, so these repairs and checks apply in both modes, and salvage still drops a hand-edited combo that names the ACP provider as a target or `decisionModel`. Repair warnings, schema diagnostics, and salvage logging redact credential-shaped path segments, including minted OpenCodex tokens, through `src/lib/redact.ts`.
`loadConfig` backs up arrays, primitives, and null before using defaults, so the repair merge cannot turn them into a valid config while discarding the original bytes.

`src/config/schema/config-schema.ts` accepts the opt-in `codexAccountPriorityFailback` preference and degrades a malformed value in a loaded file to false without discarding providers, while a write candidate carrying a non-boolean value is rejected. A malformed provider `creditPriceUsd` is dropped on load. Diagnostics carry the field warning without exposing the raw provider key. A malformed entry in `codexAccountAutoSwitchThresholds` is dropped on load with a warning and the valid entries are kept, so an unrelated save cannot erase them. Its [routing contract](providers/openai-accounts.md#ongoing-priority-failback) requires quota strategy and a positive threshold. The default-off `codexUseRemainingQuotaAccountIds` list degrades to absent when malformed; write candidates reject invalid account ids. Its [included-quota policy](providers/openai-accounts.md#main-account-policy-observations) preserves thresholds and credit-spending permission. It also keeps the Remote Link Home's `linkRequestCompression` boolean, reading any other value as unset, which is on ([`remote-link.md`](remote-link.md#per-body-request-compression)).

| Group | Keys | Resolution rule |
| --- | --- | --- |
| Listener | `port`, `hostname`, `maxConcurrentInboundBodyBytes` | The listener owns the port; `runtime-port.json` reports where it actually landed. Shared raised-body admission follows the [byte-accounting contract](transports/byte-accounting.md#raised-http-body-admission): the budget defaults to 512 MiB, clamps to 512 MiB..2 GiB, and changes on restart. Its schema and candidate recovery match `maxInboundBodyBytes`, preserving providers on malformed hand edits. |
| Routing | `defaultProvider`, `providers`, per-provider `selectedModels`, `combos` | Explicit `provider/model` wins over `defaultProvider`; combo dispatch uses the selected target's existing capability ladder and does not create a second catalog authority. For Kiro OAuth, the management API validates `providers.kiro.oauthAccountFailover.strategy` (`least-loaded`) and `maxConcurrentPerAccount` (1–100) only for Kiro; the cap persists, while active lease counts remain process-local. |
| Request pacing | `providers.<name>.requestPacing`, `requestPacing.models.<model>` | Optional client-side request-start pacing supports intervals and positive-integer concurrency caps. Provider, exact-model, and uniform per-credential-reference `keys` rules compose atomically. `keySelection` defaults to `active`; opt-in `round-robin` assigns healthy pool keys per request without persisting the active choice. Project quota, TPM and daily limits are not inferred. |
| Additional compaction instructions | `compactionAdditionalInstructions` | Optional top-level string, at most 8,192 characters, appended only to OpenCodex-generated compaction summaries. Whitespace-only is equivalent to absent. Malformed hand edits use the built-in prompt and warn without echoing the text. See [Responses compaction](transports/responses-failover.md#compaction-routing-overrides). |
| Compaction and memory routing | `compactionRouting.model`, optional `compactionRouting.reasoningEffort`, optional `compactionRouting.triggers`, optional `compactionRouting.sourceModels`; `memoryModels.extract`, `memoryModels.consolidation` | Explicit Codex compaction metadata whose `compaction.trigger` is one the block names activates a request-local override; `triggers` defaults to `["manual"]`. Optional source selectors restrict the override to exact incoming models or `provider/*`. See [Responses compaction](transports/responses-failover.md#compaction-routing-overrides). Invalid hand edits disable the block with a load warning without discarding providers; candidate writes reject invalid blocks. Each optional memory phase names a nonblank model and optional declared `reasoningEffort`; absence preserves the current route, candidate writes reject malformed values, and load degrades only the invalid phase with a warning. See [memory phase routing](transports/responses-failover.md#memory-phase-routing). |
| Catalog | `disabledModels`, `customModels`, `modelCacheTtlMs`, `providerContextCaps`, `contextCapValue`, per-provider `modelDisplayNames`, `codexAccountNamespaces`, `codexAccountPickerEnabled` | Catalog state is derived; config only records intent. Exact provider model display names are durable display only overlays. The picker flag is an explicit visibility override, while selector mappings remain the durable exact-routing contract. |
| Retained state | `appOwnedMemoryBudgetMb` | Process-wide eviction target for app-owned logs, caches, blobs, and continuation payloads. Default 256 MiB, valid 64..4096; pinned state may temporarily exceed the target, but every pin-capable store has a finite local cap and their documented aggregate stays below `APP_OWNED_WORST_CASE_PINNED_BYTES` (512 MiB). Neither value caps RSS or native runtime memory. |
| Spend | `spend.root`, `spend.identity`, `spend.pool`, `spend.retentionDays`, top-level `spendPoolAliases` | Durable token ceilings for the spend-reservation ledger. Absent is the default and means observe-only accounting: spend is still journaled and nothing is refused, so observe-only and enforced servers take the same state-directory writer lease. One live process may write one directory; explicit sibling instances need separate `OPENCODEX_HOME` directories. There is no default figure for any scope — the ledger is on by default, so a shipped ceiling would refuse real traffic on upgrade against a number nobody chose. Strictly validated and positive-integer only, because 0 would read as a budget and refuse everything; a malformed section degrades to no ceiling, which is why the write path rejects it and load diagnostics report it. Top-level `spendPoolAliases` is preserved verbatim on load; malformed mappings leave ceilings intact and refuse pool admission, while candidate writes reject them. Current provider IDs automatically own their ordinary salted pool buckets at read time; other historical labels need explicit mappings or remain conservatively unbound. Neither self-bindings nor explicit mappings persist as journal links. Padded destinations and destinations absent from the provider roster are rejected on write and warn/refuse pool admission on load. `src/lib/spend-pool-alias-validation.ts` checks the existing home salt without creating it and rejects a configured provider’s own pool alias mapped to a different provider, including when providers are added later. Live provider and full-config adoption call `reconcileLiveStateStores` in `src/lib/state-store-registrations.ts` to refresh this policy from the active roster; detached config reads do not change it. It stays outside the legacy strict `spend` object. Resolution and application live in `src/lib/spend-reservation-ledger.ts`; see [historical continuity and rollback](transports/responses-spend.md#historical-pool-continuity-and-rollback). |
| Transport | stream mode, timeouts, proxy settings, `websockets`, `linkResponsesWebsocket` (the [link WebSocket](remote-link.md#responses-websocket-over-the-link), which also needs `websockets`), `linkResponsesWebsocketOptOut` (on a Child: `true` keeps Codex on HTTP over the link whatever the Home offers; read once when the Child's listener starts), `emptyCompletionRetry` | `streamMode` persists in config.json; Windows services need a persisted input, and macOS uses it for explicit eager-relay opt-in. Empty-completion replay is an explicit top-level opt-in because its second upstream request may be billable. |
| Canonical ChatGPT upstream transport and Lite history | `providers.openai.upstreamWebsocket`, per-provider `projectResponsesLiteHostedSearchHistory` | Omitted `upstreamWebsocket` uses upstream WebSocket when eligible; explicit `false` selects HTTP/SSE without changing the canonical provider identity. `true` is rejected on the canonical row. This is independent of the client-facing `websockets` setting. `src/config/schema/leaf-validators.ts` validates `projectResponsesLiteHostedSearchHistory` as an optional strict boolean, default off; only runtime `=== true` enables the ordinary lossy policy, still limited by the exact destination and explicit Lite [hosted-search history boundary](providers-and-adapters.md#hosted-search-continuation-binding). `src/providers/model-rename-fields.ts` classifies it as provider-wide policy with no model-ID rewrite role. |
| Provider egress | `providers.<name>.proxy`, `providers.<name>.noProxy` | An absent `proxy` inherits global egress; `"direct"` or `null` forces direct egress; HTTP(S) and SOCKS5(H) URLs select a provider-owned proxy. `noProxy` uses NO_PROXY syntax and sends a matching destination direct across either a provider-owned or inherited global proxy. `src/lib/provider-egress.ts` owns parsing and request-local resolution; a Codex pool account's optional `codexAccounts[].egress` (`src/types/pool-account.ts`, validated by `poolAccountEgressConfigError`) outranks the provider's `proxy` and adds its `noProxy` ahead of the provider's.  `forwardClientHeaders` opts into `originator`, `x-client-request-id`, `x-codex-app-version`, `user-agent`, `x-codex-window-id`, `x-codex-installation-id`, `session-id`, `session_id`, or `thread-id` on Responses inference only; provider headers win and all other names are rejected on load/write and filtered at runtime. |
| Credentials | `apiKeys` | Data-plane only; never admitted to `/api/*`. |
| Native Ultra Fast Pool | `ultraFastAccountIds` | Omission allows all otherwise eligible accounts. An empty list disables Ultra Fast Pool dispatch. Persisted strings and arrays salvage trimmed, nonempty IDs with duplicates removed; malformed values without recoverable IDs, including null, disable dispatch. Diagnostics warn when salvage changes a value. Explicit writes require an array of trimmed nonempty account IDs. |
| Lifecycle | `codexAutoStart`, shim/start behavior, resume-history sync, storage cleanup | Startup safety reads these; see [`gui-and-management-api.md`](gui-and-management-api.md). |

Env values are resolved through `src/config/proxy-env.ts`, so a config value naming an env var never persists the secret itself.

`ocx doctor` reports proxy state on three separate surfaces: its own process environment, the effective `config.proxy`, and the running proxy process environment (read from
`/proc/<pid>/environ` on Linux and WSL, reported as unavailable elsewhere). Each proxy key is shown as present or absent only; `src/cli/doctor.ts` never prints or persists a proxy value, because proxy URLs can carry credentials.

Malformed optional data-loopback and nested hub-management listener blocks are disabled in memory and reported by load-time warnings and read-only config diagnostics. Ingress warnings validate the raw ingress independently, so an invalid hub sibling does not falsely blame a valid ingress. The warning names only the field; unrelated providers and keys survive. Explicit writes remain strictly validated.

The `ocx config [show]` reader in `src/cli/config-command.ts` uses those diagnostics directly. `--json` and `--source` are consumed before selecting the action, so flags alone default to `show`; repeated `--json` or `--source` flags are rejected before positional operands, and `--source` is rejected for every other action. When diagnostics report a fallback or error, `show`/`get` warn on stderr and exit nonzero (explicit `--source` still exits 0); `validate` returns exit 1 for an invalid candidate, file `export --json` emits only `{ok:true,path}`, and local `ocx provider add` saves only a candidate that passes `validateConfigCandidate`.
Its client annotation compares only the bounded service-token fingerprint with the validated client record; it does not call `loadConfig`, mutate permissions, or import the write-capable connect flow.
Generic config writers follow the [CLI plaintext-entry contract](cli-management.md); all config publication continues through the existing required ACL-hardened writers above.

`claudeCode.desktopProfile` follows the same preserve-the-rest rule. JSON `null` (or any non-string) `appliedFingerprint` / `appliedAt` is treated as unset. A profile that is still invalid after that is dropped as a whole — `src/config/salvage.ts` already does this for independent `routingProfiles` / `combos` entries — so one bad Desktop marker cannot replace the operator's providers with `getDefaultConfig()`. A `claudeCode` value that is not an object still fails the document, because there is no safe subtree to keep.
`claudeCode.cliFirstParty` is an optional boolean in `src/types/claude-code-config.ts`. The schema passes it through; the load normalizer (`src/config/load-degrade.ts`) drops a non-boolean hand edit, every reader treats only `true` as on, and `PUT /api/claude-code` accepts only a boolean. Absence means off. It is independent of `claudeCode.desktopMode`; changing CLI first-party pins an absent Desktop mode from the observation that will apply after the flag flips — an opt-out observes with `cliFirstParty` already cleared, so a shared env that predates the marker stays attributed to Desktop instead of being pinned `gateway` and removed from under it, and an owned env cannot be mistaken for CLI-only intent. The flag is written by a standalone `PUT /api/claude-code { cliFirstParty }`, including `ocx claude config set --first-party`; the mutation pins an absent `desktopMode` at the same time. The shared settings proxy status follows the ordered classifier in `src/claude/first-party-settings.ts`: unreadable settings are `unknown`; absent or unrecognized proxy URLs are `none`; a token-bearing opencodex URL beside a foreign CA is `foreign`, while a tokenless loopback URL beside that CA is `local` with unconfirmed ownership. An attributed proxy with no bound listener is `stopped`; a usable applied pair on a bound listener is `disabled` when Claude routing is ineligible and `live` when eligible; remaining mismatches are `broken` regardless of eligibility. Inspection never mints a token. A separate `ocx ensure` may write a config-derived port while this server remains bound elsewhere; status is then `broken` until the server restarts or ensure runs after restart. `claudeCode.contextAccounting` in `src/types/claude-code-config.ts` stores only `"200k"`; absence is the 1m default and `"1m"` deletes the key. `ocx claude config set --context-accounting` writes it. The surface contract is [Claude Desktop picker mode](clients/claude-desktop.md#picker-mode-the-desktop-egress-proxy). `claudeCode.nativePassthrough` is default-on: only a stored `false` sends bare Claude ids to the routed lane instead of forwarding the caller's own `sk-ant-*` credential (`wantsNativePassthrough` in `src/server/claude-messages.ts`). `PUT /api/claude-code` stores `false` or deletes the key. `ocx claude config set --native-passthrough` requires a boolean capability read from the [management API](gui-and-management-api.md#api-ownership) before sending the whole settings patch to the same resolved runtime. The PUT response must confirm the requested effective boolean. `claudeCode.extraConfigDirs` (catch-up 010) is an optional list of extra Claude Code config directories in `src/types/claude-code-config.ts`. The load normalizer keeps trimmed non-empty strings and drops the key otherwise; the schema passes it through. `registeredClaudeConfigDirs` in `src/claude/auth-detect.ts` returns the default `claudeConfigDir(env)` first and then each listed entry, expanding a leading `~`, skipping entries that stay relative, collapsing duplicates and reporting at most 16 extras. It is read-only evidence for `GET /api/connections`: OpenCodex never writes those homes or discovers others on disk, and the CLI first-party switch and its preview keep acting on the default home only. The key is edited by hand (or `ocx config set`).
`claudeCode.appendOnlyToolLoadingModels` follows the [append-only discovery contract](data-planes/claude-tool-loading.md): at most 128 provider-qualified selectors of 512 characters, optional trailing prefix wildcard, absent/off by default. `src/claude/inbound-tool-loading.ts` shares fail-closed validation with the schema; writes reject malformed lists and `src/config/salvage.ts` drops only that optional field on load, preserving providers and other Claude settings. Provider-ID rewrites carry exact and wildcard selectors without changing their model suffixes. `claudeCode.chatToolDispatchModels` is the Chat-wire counterpart with the identical selector contract, validation, salvage and provider-ID rewrite. Both lists and `claudeCode.toolSearch` are typed in `src/types/claude-tool-loading.ts`, which `OcxClaudeCodeConfig` extends; its runtime behavior is the [Chat-wire dispatcher](data-planes/claude-tool-loading.md#chat-wire-dispatcher). Absent or empty is off and byte-identical to an unset key.
`showCodexCredits` is an optional, display-only boolean in `src/types/config.ts`, default off. The load schema degrades malformed values to false; `src/config/diagnostics.ts` rejects malformed write candidates. `GET /api/settings`, its successful PUT response, and the safe `/api/config` DTO always project a boolean. PUT accepts a partial boolean update, persists it, and restores both the previous value and key presence if saving fails. The switch gates account DTO exposure without changing probes or routing; [credits identity binding](providers/openai-accounts.md#display-only-codex-credits) owns the observation contract.
The former `showCodexSparkQuota` key is inert passthrough data when loading an old config. It is absent from the typed settings contract and cannot re-enable Spark quota through the management API. Retirement does not migrate user-selected model ids or erase usage history.

## Config injection

Configuration injection exposes `configChanged` only after a successful configuration transaction, comparing admitted original bytes with final committed bytes including native feature reconciliation. Preflight, preserved external ownership, skipped writes and compensated failures never authorize a configuration-only restart. An explicit desktop restart after injection uses the [runtime process-membership contract](runtime.md#codex-desktop-process-membership); mixed Windows path spelling does not change which installation the restart targets.

One further root key is conditional rather than part of either routing form. While the web-search
sidecar is switched off (`webSearchSidecar.enabled: false`), the injection also owns Codex's own
`web_search` mode and writes `web_search = "disabled"` — the only value that removes the native
hosted tool from the model's tool list, which is what an operator running an MCP search server
instead needs. Ownership follows the routing keys: the marker-owned pair is removed again once the
sidecar is back on. It needs one record the routing keys do not, because this is the only root value
the injection REPLACES rather than only adds: the journal keeps the value it wrote
(`injectedRootWebSearch`), so a line whose ownership comment a Codex app reserialize dropped is
still recognized as ours (#1798), and the exact user-owned line it had to remove
(`replacedRootWebSearch`), which the next pass with the sidecar back on puts back in our pair's
place. A user-owned root line is therefore replaced only while the switch is off — two root keys of
the same name are invalid TOML — and is not lost while it is gone. `ocx restore` replays the journal
snapshot on top of that.

`src/codex/inject.ts` writes one of two forms. The provider id determines whether existing thread history still resolves.
Both forms write `model_catalog_json` as a filename for a sibling catalog so Windows and WSL can share it. Generated bindings for catalogs outside the config directory use absolute paths. `src/codex/paths.ts` reads TOML root string assignments, including quoted keys, and resolves paths against the config directory after expanding `~` and `~/` against the user home on POSIX. Injection and fallback removal match resolved paths against the default sibling and the journaled owned binding. Path comparison recognizes aliases of the containing directory and Windows comparisons ignore case and separator differences. The journal tracks ownership of the config binding separately from the catalog file and retains the original assignment's text for restore. A legacy journal's catalog path remains available for artifact recovery. Only a match to the resolved default sibling gives that legacy path authority over the binding.

**Loopback (default).** A single marker-owned root override, no provider table:

```toml
model_catalog_json = "opencodex-catalog.json"
openai_base_url = "http://127.0.0.1:10100/v1"
```

Codex keeps the native `openai` provider id, so new threads stay under that identity instead of
being re-tagged. History restore is manifest-authoritative: only rows whose original provider,
source, and event marker were backed up for the same state database are restored exactly. A bare
`opencodex` row is never assumed to have originated at OpenAI; it stays unchanged unless the user
explicitly runs legacy OpenAI recovery. A user-owned root `openai_base_url` is preserved instead of
overwritten, and that case also blocks managed sub-agent defaults rather than fighting the user for
ownership.

Client-compaction mode can retain that user-owned root URL alongside an injected provider table.
Its status must distinguish ownership from destination: an unmarked user-owned line may already
point to this proxy. Report that existing `openai` threads follow the configured root URL and new
threads use the injected table, without inferring a foreign endpoint or prescribing URL removal.
This diagnostic distinction does not change URL ownership, journal entries, or session history.

**API auth header (non-loopback).** The built-in `openai` provider cannot carry the
`x-opencodex-api-key` env header, so this form re-tags the root provider and appends the table:

```toml
model_provider = "opencodex"
model_catalog_json = "opencodex-catalog.json"

[model_providers.opencodex]
name = "OpenCodex Proxy"
base_url = "http://<host>:<port>/v1"
wire_api = "responses"
requires_openai_auth = true
env_key = "OPENCODEX_API_AUTH_TOKEN"
capabilities = { cyber_access_programs = true }
```

Root TOML keys must be written before the first `[table]`. Re-injection strips the stale form of both shapes — opencodex blocks, injected root base-url overrides, and stale catalog paths — before rewriting, so switching between forms leaves no residue. A root context-window override is user-owned. The inline `capabilities` line opts the `opencodex` id into Cyber access-program selections, which Codex defaults off for every id except `openai` (openai/codex 708e3e2c70; codex-rs/model-provider-info/src/lib.rs:706-710 @5505daf388). It is inline, so the owned span stays one table without a child header. `ocxProviderTableIdentity` in `src/codex/inject/provider-table.ts` treats exactly `{ cyber_access_programs: true }` as absent. Retention (`appendOcxProviderTableBlock`) and the journal's comparison with the recorded injected table (`matchesInjectedField` in `src/codex/journal-config-restore.ts`) therefore accept a table written before the line. Comparisons with the user's original value stay exact. The `ocx codex` credential gate (`src/cli/codex-launch-auth.ts`) compares with the writer's current block, so it trusts only the new shape (`tests/codex-integration/codex-launcher-security.test.ts`, `tests/codex-integration/codex-provider-table-retention.test.ts`, `tests/codex-integration/codex-journal-provider-reserialization.test.ts`).

The `name` field is the only presentation value in that table, and `codexProviderDisplayName`
chooses it (default `OpenCodex Proxy`). `resolveCodexProviderDisplayName` in
`src/codex/inject/config-toml.ts` is the single place that decides it, and every emitter goes
through `buildProviderTableBlockForTarget` so the active table, the retained compatibility table,
and the reference profile cannot disagree. Identity is deliberately not derived from it: routing
resolves through the provider id `opencodex` in the root `model_provider` line and the
`[model_providers.opencodex]` header, so a rename cannot reroute a thread or orphan a row that
already names that id (#4810). The field can never be emitted empty or omitted — Codex rejects a
provider with no name and rejects the whole config rather than one thread, which is strictly worse
than the branding it would remove — so a blank, over-length, or control-character value falls back
to the default instead of being written.

Read-only global ownership/doctor diagnostics follow links only to bounded regular files; an absent
lookup reads as none and an unreadable/changed observation reports undetermined ownership.
Project discovery instead skips links/oversized entries, and its guarded reader skips unsafe files.
Each project-warning collection shares one global snapshot for routing and trusted-path discovery,
including explicit absence or read failure. TOML parsing skips multiline string bodies rather than
reading prose as configuration; formatted doctor paths pass through user-path redaction.

> Decision record: [ADR-0017](decisions/ADR-0017-config-injection.md)

Native Codex sub-agent defaults are a separate, explicit opt-in. When `syncCodexSubagentDefaults`
is true and `injectionModel` is set, injection writes marker-owned `agents.default_subagent_model`
and, when configured, `agents.default_subagent_reasoning_effort`, and journals the values it wrote.
Unmarked values, and marked values that differ from that record (#7425), are user-owned and never
overwritten; the stale marker is dropped. Disabling and fallback restore remove only owned values.
Snapshot restore rechecks default ownership after hash matches; root `model_context_window` is never written or stripped.

An injection whose OpenCodex config explicitly selects the v1 multi-agent surface also
reconciles Codex's higher-precedence global `features.multi_agent_v2` override to disabled before
taking the journal baseline. It uses the same format-preserving feature transition as explicit
mode selection with [CLI selection admission](codex-cli-update.md#worker-realm-and-the-selection-commit-window). Inside the coordinated write boundary, the transition and
the artifact commit share one preimage. A publication conflict after the toggle, or final
coordinator validation or commit failure after the artifact writes, restores the flag, config,
profile and journal while the native and config locks are held. No competing writer can land
between them. Validation-only injection and externally managed provider configs remain read-only.
The write lock first compares the plan derived from the original input to reject stale work. After
the v1 transition, the coordinator publishes a witness derived from the rederived plan and the
post-transition input, so its recorded id describes the bytes committed by the injection.

### History backup manifest contract

`src/codex/history-manifest.ts` is the pure schema-and-identity leaf for the versioned history
backup manifest. It owns the accepted provider/source provenance tuples, platform-aware database
path identity, backup filename id, and validation from unknown JSON to a typed manifest. It does
not read files, inspect rollouts, open SQLite, retry, fingerprint, write, or delete anything.

On Windows the path identity strips the extended-length prefix (`\\?\` and `\\?\UNC\`)
before resolution, because Codex records both spellings for the same file and comparing them
literally failed the integrity check for intact sessions (#4442). A database path spelled with
that prefix hashed to a different backup filename before the normalization, so the readers
(`history-provider.ts` for mutation, `native-residue.ts` for observation) fall back to the
legacy filename when no canonical manifest exists. When both names exist the canonical manifest
wins and the legacy file is left in place; a conflict is never resolved by silently replacing
either file. History Worker job targets use that same canonical-first lookup rather than passing a canonical-only filename that would bypass the provider's legacy fallback.

`history-provider.ts` remains the strict mutation owner and maps shared validation failures to its
restore/no-op integrity states. `native-residue.ts` remains a read-only observer and maps the same
result to clean, residue, or indeterminate before inspecting referenced rollout files.
One observation reads at most 64 MiB of rollout content across the history database and backup
manifest together. The budget resets on each observation. A file that would exceed the remaining
budget produces `indeterminate` before its content is read; exhausting the budget never proves
that the history is clean. Classification stops at the first indeterminate surface, while a
residue result still allows later surfaces to report uncertainty. This bounds repeated CLI
startup checks on large conversation histories without rewriting history or weakening the
coordinator's existing refusal and compatibility paths.

> Decision record: [ADR-0018](decisions/ADR-0018-config-injection.md)

If the root config selects a provider other than `openai` or `opencodex`, injection must leave the
config byte-for-byte unchanged and skip profile creation/updates and history metadata restoration. External
provider managers own that routing configuration, and replacing their provider id can hide
otherwise intact Codex sessions. This ownership check must run before catalog/cache refresh,
journal creation, and the background history restoration guardian. A provider table counts as an
external owner only when it carries a `base_url` — a gateway names somebody else's endpoint. A
base-url-less table is the Codex desktop app's own native-routing placeholder (since app 26.924
each app-managed rewrite writes `model_provider = "custom"` plus such a table, stripping the
injected root keys alongside), which re-injects cleanly because the injector strips a root
`model_provider` line first. Recovery is drift detection (`src/codex/config-drift-heal.ts`): the
auto-refresh tick re-injects the config when a root key the journal says was injected is missing on disk (`openai_base_url`, the realtime sideband, or `model_catalog_json` when the journal records a catalog path) or holds a URL an earlier injection under the same journal wrote; a present key with any other value is the user's and is left alone. The first heal in a process logs one warning naming the keys and stating that other settings were kept (`codexConfigHealNotice`); later heals log one quiet line.
The heal calls the injector directly (no provider discovery or catalog write), but first requires the same positive service-home ownership used by unattended sync. It waits at most the tick's 1-second commit-lock deadline, and its `beforeClientWrite` guard rechecks that ownership and refuses the write once it is lost, the timer generation changed, or the persisted config no longer matches the tick's snapshot; the catalog path is a bounded read-only lookup of the journal's `injectedCatalogPath` (a regular, parseable catalog) falling back to the default; with no usable catalog the heal is deferred to a later tick, and "healed" is reported only after the keys are observed on disk.

`ocx sync` and `ocx restore back` run the injector's non-writing preflight before provider
discovery or catalog/cache replacement. Deterministic config and ownership refusals therefore
leave the existing catalog and cache untouched, and their concrete messages are emitted on stderr.
The earlier service-home admission refusal logs one path-free line; `POST /api/sync` returns its reason.
Exactly one conversation-history refusal scopes the relabel unit instead of vetoing the apply
transition, and only because it is permanent. Codex allocates paginated rollout ordinals inside
its own writer, so `history_paginated_requires_native_writer` is not retryable: when the admitted
candidate preserves any existing provider table, the transition writes config, profile,
and `model_catalog_json`.
On successful apply, the relabel job is skipped without spawning
its Worker, and the reason travels in the human message and in the structured
`historyPreflightFailureReason` field *alongside* `success: true`. Every other reason — an
unreadable state database, a rollout whose identity changed, a preflight that could not run —
describes a store that may be relabelable on the next attempt, so those keep the hard refusal
and the compensating rollback. Recording them as a stand-down would mark the transition
converged and suppress the relabel permanently.

That stand-down applies only when the provider tags left in place still resolve through the
resulting configuration. A provider-table transition that finds a paginated `openai` row returns
`history_paginated_openai_requires_native_writer`, because removing the root `openai_base_url`
without relabeling that row would route a resumed conversation through Codex's built-in OpenAI
provider instead of this proxy. That reason selects a third state rather than a refusal:
`src/codex/inject/paginated-openai-compat.ts` keeps the marker-owned root override beside the
provider table, exactly as the client-compaction form already does, and the transition completes
with the relabel standing down. Codex merges the override onto its built-in `openai` entry when
it builds the provider map, so the row keeps reaching this proxy while never being rewritten, and
the retained value is journaled as OpenCodex's own so restore can still take it out.

Two cases cannot reach that state. An admission-token form cannot use the root key at all —
Codex's built-in entry carries no `x-opencodex-api-key` header — so it keeps the refusal, and the
message names the two configuration keys that resolve it (`unauthenticatedLoopbackListener`,
`syncResumeHistory`) instead of saying only "do not retry". A root line the user owns is left
alone and the conversation follows the destination they chose, which is the same guarantee the
injector makes everywhere else about a line it does not own. Refusing the whole transition with
no named way forward was the 2.60.0 regression in #5321: nothing was written, the integration
stayed disabled, and the only exits a reporter could find were deleting the affected
conversations or downgrading. On Codex 0.166+ it becomes a hard refusal ([Codex home](codex-home.md), #8191).

Rows this home tagged `opencodex` resolve through a `[model_providers.opencodex]` table.
Apply retains that existing definition before building the candidate witness, even when
history preflight passes. The root-override form still selects the built-in provider for new
conversations. Background history work is not atomic with config publication, so its future
success cannot authorize retiring the old definition first. If native pagination begins after
artifact commit or while the worker starts, the old references still resolve and any worker
failure is reported. Paginated rollout bytes and thread rows remain untouched. Explicit
restore and removal retain their separate guards below.

Treating the refusal as a veto is what made every current Codex home unusable: paginated
rollouts refuse unconditionally, so `model_catalog_json` never reached config.toml and both the
app and the CLI fell back to their built-in model list. `ocx sync` reported success anyway,
because that reason was special-cased into a `catalog-only` result — the downgrade is gone, so a
refusal that survives is a real config or integrity failure again.

Restore and removal now have that seam, so they no longer refuse on this one reason. The
argument that forced the refusal still holds — stripping the provider definition while its
threads still point at it would orphan them — but it only ever justified keeping the
`[model_providers.opencodex]` table, not keeping the routing that aims plain `codex` at the
proxy. Those are separable, and conflating them is what let `ocx uninstall` remove the proxy
and leave the config pointing at it.

On `history_paginated_requires_native_writer`, restore and removal take every OpenCodex root
routing key out and retain the provider table verbatim, captured from the pre-transform bytes
and re-appended into the same buffer so the file never passes through a state that names a
provider it does not define — upstream fails the entire config load on a missing provider id,
not the single thread. The history relabel is skipped rather than attempted, so paginated
rollout bytes and thread rows stay untouched here exactly as they do on apply. The result is
reported as `partial`, naming the retained lines and the command that removes them.
`ocx restore --remove-codex-provider-table` is the explicit opt-in for full removal, and it
states that conversations already tagged `opencodex` stop opening. Every other refusal reason
keeps the hard refusal and the compensating rollback.

Unattended sync, `POST /api/sync`, and every other config or ownership refusal keep the hard
failure above.
The real injection still revalidates under its normal write boundary after catalog convergence;
the preflight is an early no-write guard, not an authorization token for a later write. Stop history writes follow the [lifecycle ownership boundary](runtime.md). Synchronous H lock unavailability is a history artifact failure, using the same outcome formatter as the Worker path; it does not latch connection ownership or prevent separately guarded Grok cleanup.

> Decision record: [ADR-0019](decisions/ADR-0019-config-injection.md)

`supports_websockets = true` is appended to the provider table only when `websocketsEnabled(config)`
returns true.

## Desktop compatibility switches report three things, not one

`codexDesktopAuthless` and `codexClientCompaction` take effect through injected `config.toml`; persisting
them is not applying them, and `convergeCodexCatalog` (catalog scope only) never calls `injectCodexConfig`.

`PUT /api/settings` runs the real injection after catalog convergence and after the config mutation
lock has closed — coordinated Codex writes take the Codex write lock before the config mutation
lock, so awaiting the injector inside that transaction would invert the order — and reports
three separate facts per switch: the **stored** value in `config.json`, the **effective** value
this bind and role will actually produce, and whether `config.toml` was **applied**, with the
reason and retryability when it was not. `src/codex/desktop-switches.ts` owns that projection.
When an external `model_provider` owns `config.toml`, injection preserves the file and reports the
effective switch and authentication source as externally controlled; a report that attempted no rewrite
applies the same `currentExternalCodexModelProvider` predicate via `observedCodexDesktopSwitchApply`.
A present-but-unreadable `config.toml` reports `ownership_undetermined` with `null` effective values and
sign-in answer, since a foreign provider may still control them; both apply gates and injector-error
observation keep that record, and recovery advice asks for a later settings read, not sync.

Effective values come from `isEffectiveCodexDesktopAuthless` and
`isEffectiveCodexClientCompaction` in `src/codex/loopback-target.ts` rather than a second copy
of the predicate, because the reporting answer and the injection answer diverging is the defect
being fixed: a non-loopback bind without the unauthenticated loopback listener drops the
authless flag while the API read back the configured `true`.

The report also states the auth-source consequence. The flag decides `requires_openai_auth` in
the injected provider table, which is what Codex reads to decide whether to ask the user to
sign in at all, so flipping it changes whose identity is in use and the user is told at the
moment they change it. The pre-existing top-level `codexDesktopAuthless` and
`codexClientCompaction` booleans keep reporting the configured value for compatibility; the
report is additive.

## Profile and fast tier

When opencodex owns routing, it also writes `$CODEX_HOME/opencodex.config.toml` as an explicit profile
target. Codex config uses `service_tier = "fast"` and `[features].fast_mode = true`;
catalog/request tier metadata may use `priority`. Do not collapse these spellings into one value. Provider `responseTierAuthoritative` is an optional strict boolean validated by `src/config/schema/leaf-validators.ts`; it changes response evidence only, as defined in the [response-tier observation contract](transports/responses.md#response-tier-observation-authority). Regenerating that profile (`preserveUnmanagedProfileKeys` in `src/codex/inject/config-toml.ts`) carries the previous profile's plain root assignments forward as their original source text, above the first table. Nothing is decoded and reserialized, so a 64-bit integer Bun cannot represent survives. The generated profile wins every collision: keys in `MANAGED_PROFILE_ROOT_KEYS` are never carried, even when the active template omits them, and a carried key named like the first segment of a generated table (`features`, `model_providers`) is dropped, because TOML forbids defining a table twice. Table bodies and dotted root keys are not carried. The injector re-reads the profile under the write lock and refuses retryably when it differs from the bytes the plan carried from (`tests/codex-integration/codex-profile-preservation.test.ts`). That refusal leaves the profile untouched. After a later failure, rollback reverts the profile only when this injection published it and the file still holds exactly those bytes, so an edit another writer landed survives (the `profilePublish` argument of `restoreCodexPreImages`); config and journal roll back as before.

## Provider output defaults

`OcxProviderConfig.defaultMaxOutputTokens` and `modelMaxOutputTokens` are OpenAI Chat wire defaults,
not context-window metadata. They are applied only when a Responses request omits
`max_output_tokens`; an explicit request value wins, then a model-specific configured value, then
the provider default, then the adapter omits `max_tokens`.

Both fields must stay positive finite integers at disk-config and management validation boundaries.
Registry entries may seed them through `providerConfigSeed`, key-login derivation, OAuth reconcile,
and `routeModel`, but user config overrides registry defaults per field/key. Startup and login follow the [OAuth reconciliation contract](providers/oauth-reconciliation.md).

`src/providers/resolved-model-policy.ts` is the detached static-policy authority for this merge
contract. It preserves each field's existing rule rather than assigning one global priority:
operator scalars and explicit booleans fill over registry defaults, per-model maps fill per key with a case-varied operator key claiming the registry row,
restriction lists form a stable union, and hard wire pins precede valid operator overrides and
registry wire defaults. Exact OpenCode Go pins and the Command Code API-key preset's case-insensitive
`claude-` prefix pin both select Anthropic Messages; the latter applies only at
`https://api.commandcode.ai/provider/v1` and leaves MiMo and `command-code` OAuth unchanged.
Only the canonical `openai-apikey` provider merges
`modelContextWindows` and `modelMaxInputTokens` by taking the lower positive value across
case-equal keys, retaining the operator's row spelling and provenance even when registry-clamped;
other providers use ordinary operator-per-key fill. Its output is recursively
frozen and carries field/model provenance. It never persists resolved policy and excludes API keys,
account selection, quota, health, cooldowns, discovered availability, and request-owned evidence.
Observed context/input/output values are combined only in a call-local projection that can narrow a
captured static cap but cannot write observations into the static result.
The resolver's model id is the post-alias, post-virtual-rewrite wire identity. An exact nonempty
`modelCapabilities[model].inputModalities` declaration outranks the legacy per-model modality map;
an empty declaration is non-authoritative and falls through. OAuth/key override admission remains a
live caller decision: the resolver accepts only its credential-free effective auth mode and records
that provenance, never the key, reference, or usability evidence that produced it.
Canonical static catalogs force live discovery off, narrowly recognized generated reasoning shapes
are repaired before freezing only for a matched registry transport, and same-named custom
destinations keep their operator-owned values. Key-auth service-tier defaults apply only to a
captured key authority; exact-model provenance comes from the merged key/registry map, then falls
back to the resolved provider capability provenance. A model max-input value is bounded by its
resolved context window.
Legacy model maps resolve exact id, then the base before a colon suffix, then case-folded exact id; the separately captured explicit capability row remains exact-only. Per-model provenance is assigned from the key that wins that same merged lookup, not from an independent source search.
Provider seed/enrichment and request routing consume the same field-level resolver. Persisted config
still stores operator intent rather than the frozen result; registry-only policy is applied at
capture/route time and explicit false or empty declarations retain their field-specific meaning.

## Provider validation ownership

The file loader and diagnostics report an invalid `codexDaybreakModel` pin and discard only that field in memory. Stored config bytes are preserved on read. Candidate writes stay strict. A valid model ID missing from the serving account's Blue roster remains pinned and is refused at dispatch.
`src/config/provider-validation.ts` owns the shared payload checks for persisted config, CLI writes and management DTOs.
`src/config.ts` uses the same checks for Zod refinement and re-exports them for existing callers. Validation error text,
ordering, and cross-field rules are part of the write/load contract: management requests and hand-edited `config.json` accept and reject the same provider shapes. Before validation, `src/config/opencode-wire-upgrade.ts` shares the Zen Gemini and Claude upgrade in `src/config/opencode-zen-upgrade.ts` and normalizes saved Chat/Responses overrides for newly pinned Go Gemini and Qwen models, including previously valid Responses-only hosted-tool preferences. Go uses validation's historical fixed-destination and key-auth rules; its older Anthropic pins and overridable Responses defaults retain normal validation. Runtime and diagnostics-backed reads share this upgrade, preserving unrelated providers, accounts and routing. Reads warn without rewriting the file; explicit edits persist the normalized configuration, and new writes still reject incompatible overrides and preferences. Unsupported authentication modes and invalid override values retain normal validation.

Provider `projectContext` accepts `"off"` or `"on"` only for native `command-code`; `src/config/schema/leaf-validators.ts` rejects other adapters on load, while `src/config/provider-validation.ts` and `src/server/auth-cors.ts` reject them on management writes. This editor-owned outbound-file field follows [provider and adapter selection](providers-and-adapters.md).
Provider `anthropicOAuthUserInstructions` is an optional boolean in `src/config/schema/leaf-validators.ts` and an editor field in `src/server/auth-cors.ts`. Only explicit `true` activates the [translated Anthropic OAuth instruction placement option](adapters/registry.md#translated-anthropic-oauth-instructions).
The Google tool-schema policy uses a closed enum at this boundary. Unknown values fail config load, management admission, and command-line creation rather than silently degrading to compatible mode.

> Decision record: [ADR-0020](decisions/ADR-0020-provider-validation-ownership.md)

## Provider relative send paths

`src/config/provider-relative-send-path.ts` owns the initialization-independent
`providerRelativeSendPathConfigError` check. The schema leaf re-exports it for compatibility;
`src/server/auth-cors.ts` imports the pure module directly, so this validator adds no
runtime dependency on config-schema initialization.
Both `responsesPath` and `chatCompletionsPath`
must be strings beginning with `/`, without a scheme, query or fragment; omission is allowed.
Provider registration/replacement rejects invalid values before DNS, persistence or catalog
refresh. Editor PATCH checks also validate retained paths when they revalidate a merged provider;
pacing-only and other existing validation bypasses are unchanged. No send-path PATCH setter is added.
`tests/server/management-provider-validation.test.ts` covers rejection without live/disk mutation
and valid-path persistence/reload through the actual management handler.
`tests/server/provider-send-path-import.test.ts` loads the management boundary before the
config facade in a fresh process, so an earlier schema import cannot mask an initialization cycle.

## Restore

`ocx stop`, `ocx restore` / `ocx eject`, `ocx service stop`, and `ocx service uninstall` must strip
opencodex config and routed catalog entries without damaging native Codex state; parent stop also enforces [connection ownership at each write](runtime.md#remote-hub-hardening-ownership). Stopping a hub preserves its unbound server catalog for linked clients. Explicit restoration cleans that preserved catalog when retained ownership evidence still permits cleanup; if an external provider has adopted the preserved catalog, its routed rows remain intact. Catalog restoration
omits retired bare/account-qualified native rows even when they occur in a pristine backup;
the backup itself is not rewritten. See the [catalog contract](catalog.md#shared-catalog).

Full `ocx uninstall` config cleanup is ownership-manifest based. A fresh config directory receives a
root-bound owner marker and an uninstall manifest before its first atomic config write. Uninstall
validates both bounded metadata files, rejects path traversal and a symlink/junction config root,
and removes only normalized manifest entries, resolved from the canonical root without passing through a linked directory ([removal rules](config-ownership.md#removal-stays-inside-the-root)). Manifest-owned directory links are unlinked without
traversing their targets. Unknown files, including unrecorded per-catalog hashed backups ([catalog ownership rules](catalog.md#shared-catalog)),
remain in place and make the command report a partial uninstall with their exact paths. Manifest updates and the uninstall tombstone are in [config ownership](config-ownership.md).

The OAuth downgrade copy is registered before the exclusive copy, so owned uninstall includes
it (a full manifest skips it). Destructive OAuth mutations rewrite that copy without the removed provider through the
no-follow writer variant that leaves the owner manifest untouched, so a copy an earlier install
left unregistered stays unclaimed. Invalid-config recovery copies are deliberately NOT registered: their names carry
a timestamp, so one entry per invalid load would grow the uninstall manifest without bound, and
the manifest stops validating past its path ceiling. A manifest that stops validating makes
uninstall refuse outright, which would leave credentials on disk. Sweeping those copies by name
pattern at removal time is the shape that fits; it is not in this change. Registration is best-effort: an intentionally
unowned legacy home or a metadata-write failure must not suppress the recovery copy. Migration
leaves an existing OAuth downgrade copy unchanged and never retroactively claims it; only a
destructive mutation rewrites it, to drop the removed provider. Both a `false` registration
result and a thrown registration error emit the same fixed warning without error details. Unregistered copies
remain subject to the existing partial/refused uninstall result.

Legacy nonempty config directories are deliberately not retroactively claimed. If either ownership
file is missing, malformed, or bound to another root, uninstall refuses config deletion and reports
the residual directory for manual review; there is no recursive-delete fallback.

## Remote client key files

The connection's `tokenFingerprint` participates in [`ocx status` credential binding](runtime.md#remote-hub-status-credential-binding).

Client catalog readiness observes the selected Codex runtime without creating or rewriting `codex-runtime.json`; general status reuses its already-resolved command under the [runtime contract](runtime.md#remote-hub-hardening-ownership).

Client connection metadata stores a stable `apiKeyId` and a non-secret rotation `pendingOperation`. The current data secret remains only in `service-api-token`; a bounded rotation temporarily keeps the old secret in owner-only `service-api-token.prev`. Commit or recovery clears the marker before orphan cleanup. `ocx disconnect` is local-only and leaves remote revocation to the hub's **Integrations → API Keys** page. Hub and local usage stores are not mirrored.

Codex display-cache expiry, retained blocking main-policy evidence, and reset history follow the [quota cache contract](providers/openai-tiers.md#quota-cache-and-short-window-history); automatic account decisions also use [spendable credit evidence](providers/openai-tiers.md#spendable-codex-credits).

`codexPreserveSignedInAccount` is an optional boolean defaulting off; malformed loads fall back to false and malformed writes are rejected. Its [identity-aware ordering contract](providers/openai-accounts.md#preserve-signed-in-quota) preserves custom priorities. `codexPool.excludedPlans` is interpreted only by automatic selection; its all-excluded and explicit-route behavior follows the [plan exclusion contract](providers/openai-accounts.md#automatic-pool-plan-exclusions). Optional `codexPool.startIdleWindows` defaults off and follows the [idle-window steering contract](providers/openai-accounts.md#idle-window-steering), using real new requests to start observed idle 5-hour windows.
Connected CLI usage follows the [client-scoped hub usage contract](dashboard-and-usage.md#usage-accounting); local management and account data remain separate.

The unregistered executor CLI module stores Remote Workspace state separately from client configuration; see [Remote Workspace](remote-workspace.md).

Remote Workspace uses a separate, explicitly enabled server surface with structural WebSocket callbacks and awaited per-server cleanup; [its contract](remote-workspace.md) owns that integration.

Usage consumers preserve positive incomplete-history metadata as specified in [usage accounting](dashboard-and-usage.md#usage-accounting); readable totals are not represented as a complete ledger. Upstream API-key usage follows the [physical-attempt account attribution contract](dashboard-and-usage.md#upstream-key-account-attribution), independently of subscription quota observations.

`dropCodexSafetyBuffering` is an optional boolean, default false. Invalid API candidates reject;
malformed persisted values stay disabled. It controls only the allowlisted client-output hints
described in [Responses transport](transports/responses.md), not upstream policy or model selection.

## Codex Pool low-quota protection

Optional `codexPool.creditsLast` defaults off. It puts accounts without a confirmed full included window ahead of credit-backed accounts within the applicable model cohort in automatic pool selection and retries, and can rebind a thread between turns. Automatic Daybreak selection picks the newest eligible model cohort before applying this preference. It never grants credit consent or overrides an effective manual pin or account-owned file affinity.

`codexPool.lowQuotaProtection` is opt-in, requires a 1–100 threshold and a selected action/window when enabled, covers pool accounts only and is independent of proactive switching and the main account’s per-window hard lock (`codexMainAccountHardLockThresholds`, short/long integers 80–100 defaulting to 98/98, owned by [OpenAI accounts](providers/openai-accounts.md)). `src/codex/low-quota-protection.ts` pauses in live `pausedCodexAccountIds` before selection, then coalesces a deferred config save with bounded retry and shutdown flush. Fresh accepted observations reach `src/codex/low-quota-observer.ts`; credits-only and expired windows do not act. Manual resume suppresses repause across currently qualifying window episodes; a new reset boundary or below-threshold reading re-arms the policy, but never automatically resumes an account. A timed-out in-flight save remains pending until its eventual success or failure; queued work is cancelled at owner close. An unsuccessful save does not survive restart. The default alert is log-and-API only and records `logged`, not notification delivery. Optional `actions.desktop` (valid only with `notify`, checked even while disabled) is read from the live policy per notice; `src/codex/low-quota-desktop-notifier.ts` resolves a macOS `osascript` or Linux `notify-send` sink with fixed argv, a timeout and an abort signal, returns none on other platforms or in an armed test process, and never receives email, alias, id or credentials. Shutdown, and every episode end detected by the next observation (reset boundary, recovery, account removal, policy change), aborts an in-flight notice and records one `cancelled`; config mutations alone do not cancel, so a notifier is otherwise bounded by its five-second timeout. A `failed` notice retries no sooner than five minutes later on the next eligible observation, and each episode writes its log line once.

## Management-backed CLI commands need a management plane

`src/cli/runtime-api.ts` is the single client every headless management subcommand calls through, so
it owns the refusal as well as the request. `runtimeBaseUrl` resolves the live listener through
`findLiveProxy`, and when that listener reports the client role — see
[the client role owns no management plane](gui-and-management-api.md#the-client-role-owns-no-management-plane)
— it refuses with `RuntimeApiError` status 503 instead of dialing it. The message names the port,
states that the listener serves only the machine routes, points custom-model and other management
edits at the hub the machine is connected to, and gives the on-machine alternative: edit
`customModels` in `config.json`, then run `ocx sync`. The status is also the honest exit code, since
`runCliAction` maps 404 to exit 4 and would otherwise report a missing record. Shared integer options in `src/cli/runtime-api.ts` accept decimal safe integers with optional comma/underscore separators between digits and apply each caller's minimum. Blank, hexadecimal, exponential, fractional and unsafe values fail before management requests.

A 404 body carrying both `method` and `path` is rendered as the route that listener does not serve,
so any not-served-here answer stays legible rather than printing a bare token. `ocx models edit` in
`src/cli/models-runtime.ts` narrows the opposite case: only a 404 without those keys is the
management handler's own unknown-id answer, and it names the id and `ocx models list-custom`.

Paginated and migration-capable history follows the [authoritative writer contract](codex-home.md#paginated-history-writer-boundary); this document adds no independent writer guarantee.

Private pool credential metadata follows the [quota-history publication identity contract](providers/openai-accounts.md#quota-history-publication-identity); credential-only and account DTO projections omit it.

Codex pool settings for `reset-first` and `preserve-long-quota` follow the [account ordering contract](providers/openai-accounts.md#reset-first-account-ordering).

The Cline client keeps connection settings and models in a separate native file pair; client path overrides and reversible writes follow [Cline paired files](clients/integrations.md#cline-paired-files).

`claudeCode.stabilizePromptCache` is a default-off operator setting for
[translated instruction stabilization](data-planes/inbound-compat.md#opt-in-claude-instruction-stabilization).
Config JSON preserves the boolean; only literal true activates the role-changing transform. `claudeCode.compactGuidance` follows the same literal-true rule for [compact length guidance](data-planes/claude-tool-loading.md#opt-in-claude-code-compact-guidance) on translated Messages routes.

The lightweight top-level CLI help counts Cline CLI among the fifteen registered export clients; registry parity remains covered by the client help and integration tests.
Pool quota producers and account commands follow the [bounded raw-observation contract](providers/openai-accounts.md#bounded-pool-quota-observations), separate from the latest display snapshot and capacity estimates.

The account history response can include a [low-confidence effective capacity estimate](providers/openai-accounts.md#observed-effective-token-capacity); usage normalization retains local-answer provenance so local responses cannot supply samples.

Account quota surfaces use [safe probe diagnostics](transports/inventory.md#account-quota-failure-diagnostics) separately from quota validity, credential health and routing authority.

The OpenCode launcher resolves the existing local management origin from the live bind and configured hub ingress. Its admin credential comes from the existing admin environment/file policy; an absent credential fails without substituting a data key.

The optional `autoReviewOverride` block stores a global approval reviewer selector and enabled flag. The Models settings route validates and normalizes writes, restores the live block when persistence fails before publication, and reports catalog convergence; the dashboard shows pending when the catalog did not commit. Malformed hand edits drop this block without discarding other configuration. Provider `autoReviewModel` and `autoReviewModelOverrides` accept validated final-catalog selectors. Per-model keys preserve case and accept the existing raw/encoded slash equivalence. File-load degradation removes malformed optional selectors only; management writes reject malformed shapes. Omitted provider saves preserve selectors, explicit clears remove them, and raw editor candidates adopt normalized values before persistence and live replacement. See [catalog ownership](catalog.md#provider-scoped-approval-reviewer). The optional `comboSuggestionExcludedProviders` array is owned by `src/config/schema/config-schema.ts`. It accepts up to 256 trimmed, deduplicated provider names of at most 256 characters each. A malformed value is dropped during parsing. Removing the last exclusion removes the key. Each exclusion write changes one provider under the config mutation lock. The preference filters dashboard suggestions and leaves configured combo targets in place. `src/server/management/combo-suggestion-routes.ts` reads exclusions and stored combo consent from persisted configuration for the policy GET and rechecks both under the mutation lock when saving a suggestion. Every suggested target is metered because subscription channels can incur charges too. Create records explicit dashboard consent and append requires existing combo consent. The classifier in `src/combos/suggestion-channel.ts` ranks channels for placement. Each OAuth ranking entry requires the registered provider ID, adapter, auth mode, and exact normalized destination. See the [provider billing and account notes](../docs-site/src/content/docs/guides/providers.md).

- Canonical ChatGPT Codex forward uses the Codex login account channel and the same destination predicate as Responses transport.
- `xai` OAuth uses the Grok CLI subscription gateway. The public API-key lane is metered.
- `kimi` OAuth uses Kimi Code Plan quota on the Chat wire.
- `kimi-responses` OAuth uses the same Kimi Code Plan entitlement on the Responses wire.

Other channels require metered-target consent. The registry audit leaves Devin and Kiro metered because of credit billing, OrcaRouter because OAuth issues an inference API key, and Nous because its catalog mixes paid and free models. Claude OAuth instances can draw from extra-usage credits, including for third-party apps. Google Antigravity, Cursor, Zed, Command Code, WorkBuddy AI, DeepSeek Harness, Meta Muse and GitHub Copilot remain metered because the account and catalog descriptions do not establish flat-rate coverage for all requests. Vertex retains its separate metered tier. Custom forward gateways and unknown OAuth channels default to metered.

Display-name validation retains prototype-shaped model IDs as data; reviewer-target map validation remains separate and rejects its reserved keys.
## Explicit per-model capability declarations

Provider-wide `inputModalities` is an optional nonempty array of `text`, `image`, `audio`, or `video`. `providerInputModalitiesConfigError` in `src/config/provider-validation.ts` validates both the config schema and management writes; malformed file values degrade to `["text"]` before parsing without rewriting the file or dropping the provider. Registry defaults remain runtime-only and apply only at the registry destination; exact model declarations outrank the provider fallback. `modelCapabilities` on `src/types/provider.ts` stores exact model-ID entries with optional inputModalities, contextTier, video.processing, deepseekImageFiles, mistralMaxImages and maxImagesPerRequest (integers 1–1000), toolCalling (boolean; `false` makes both `openai-chat` builders send that model no tool fields and refuse a mandatory tool choice before send, via `src/adapters/openai-chat/tool-calling.ts`), responsesCustomTools and reasoning axes. The separate Responses axes `responsesOutputEncryptedContent` and `responsesWebSearchContentTypes` are optional booleans keyed by exact, case-sensitive model ID; they do not use the reasoning axes’ case-insensitive registry merge. A management PATCH can set either axis to `null` to clear only that override. The reasoning axes are strict optional booleans: `supportsReasoning`, `supportsThinkingToggle`, `supportsReasoningEffort` and `defaultThinkingEnabled`. Each merges independently over the registry row matched by case-insensitive model ID; an unrelated operator axis does not erase registry reasoning facts. Omitted axes may inherit registry or supported legacy evidence; absent evidence stays unknown. Explicit false is retained, and `supportsReasoning: false` suppresses both controls and the thinking default. These facts are separate from the `thinkingToggleModels` wire declaration and from client-only effort aliases; see [reasoning capability resolution](providers-and-adapters.md).

`src/config/provider-validation.ts` strictly validates writes and merges PATCH axes without sharing live objects; null map/model/axis/processing tombstones delete, while empty PATCH objects do nothing. Complete POST/PUT replacements reject tombstones. File reads retain valid sibling axes when a reasoning boolean is malformed; malformed explicit modalities restrict to text with a diagnostic. The two catalog writers receive explicit config and gather fingerprints include the map. This storage contract alone does not activate a context tier, advertise a larger window or enable video processing. Separately, `modelContextTiers` actively selects `default` or `long_context` for GitHub Copilot models: config and management writes validate exact IDs, PATCH merges entries and null clears the map, CLI edit writes the map, and OAuth login preserves it.

The text-only consumer reads exact inputModalities declarations before legacy hints. CLI add/edit `--text-only` targets one model and preserves sibling declarations; `src/vision/eligibility.ts` routes declared text-only models into existing image-description or explicit-omission handling. Positive routed image declarations override stale candidate metadata, while native catalog authority retains its existing legacy policy. `PUT /api/combos` accepts a request-only `visionSidecarTargets` array of exact combo-member `{ provider, model }` pairs (validated against the submitted combo's normalized targets, deduplicated, rejected while `imageInput` is `"disabled"`). An entry whose provider is unconfigured, whose model already accepts image input through any source, or whose exact declaration, custom row, or provider `modelInputModalities` hint lacks `text` is rejected with 400 instead of being overwritten; an entry the sidecar already covers through any runtime source (exact declaration, custom row, `noVisionModels`, legacy record, registry enrichment) is skipped as a no-op. Accepted entries merge `inputModalities: ["text"]` through the same validation/merge helpers, and the combo write, reference migrations, disabled-selector rewrite and capability patches commit in one provider-patch transaction — a failed save restores all of them. The field never persists under `config.combos`, and removing a member from the combo leaves its provider declaration in place until cleared explicitly.

An explicit custom row is the operator's own definition of one routed model, so its `customModels[].inputModalities` outranks the provider-level vision hints (`noVisionModels`, `modelInputModalities`) for that exact `provider`/`modelId` identity. `modelCapabilities` keeps the top slot as the dedicated capability axis, including for the `ocx provider edit --text-only` write. The catalog overlay in `src/codex/catalog/routed-gather.ts` copies that declaration onto the advertised row directly, and the request-path predicates in `src/vision/eligibility.ts` and `src/vision/plan.ts` read the same field through `customRowInputModalities`, so an advertised row and the dispatch decision can
no longer disagree about one model. A custom row that declares no modalities stays silent rather than becoming a text-only claim.

Every consumer that answers "can this model take an image" applies one rule to the declaration:
image is absent from the list. A row declaring only `audio` or `video` therefore counts as
image-incapable in both `requiresVisionPreprocessing` and `modelAcceptsImageInput`, rather than
being treated as a text model by one and an image target by the other.

## Catalog auto-refresh
`src/config/schema/auto-speed.ts` validates the optional `autoSpeed` section. A malformed section is ignored on load. `validateConfigCandidate` in `src/config/diagnostics.ts` checks raw CLI writes and imports before that fallback can discard the section. Settings GET supplies disabled, `inherit` and a 5% reserve by default. PUT requires `enabled`, preserves omitted subfields, restores state on save failure and triggers catalog convergence.

`catalogAutoRefresh` on `src/types/config.ts` stores an optional `enabled` / `intervalMinutes` section that defaults on at a 60-minute cadence: an absent section or absent `enabled` enables refresh, while explicit false or `intervalMinutes: 0` disables it. The default applies where `shouldSyncCodexOnStart` holds and to non-sibling hubs, and also refreshes the OpenCodex provider roster on a non-sibling standalone install whose Codex integration is off. A hub without a managed local client refreshes only stored Pool rosters and the OpenCodex discovery store; it never probes the host runtime, claims the native login, or enters local catalog convergence by default. Explicit `enabled: true` preserves the existing opt-in convergence after Pool discovery. For an unmanaged non-sibling install, that provider refresh does not probe Codex or start its bundled runtime probe; combo derivation may read existing catalog metadata from CODEX_HOME, but never writes to or creates that directory, unless enabled:true opts into today's local convergence. Siblings and runtimeRole client do no provider work. A malformed section is dropped by the load schema and therefore uses the default. `src/config/feature-flags.ts` resolves the cadence; an explicit `intervalMinutes: 0` keeps the unref'd timer idle, and any other value is clamped up to 15 minutes because upstream `/models` caches have not moved below that and a shorter tick only multiplies rate-limit exposure. `src/codex/catalog-auto-refresh.ts` owns the unref'd interval and a single unref'd three-minute startup tick that `src/server/background-lifecycle.ts` starts beside the quota reset poller; stopping cancels both timers, and adopting a new cadence re-arms only the interval; a tick that is enabled and non-dormant drives the same catalog-only converge funnel management mutations drive, except for the hub discovery-only path. Each tick arms its independently loaded config snapshot as a detached baseline before provider work, so the discovery save rebases every field — the listener binding and sections absent from the snapshot included — against the disk state at save time and concurrent hand edits survive the tick — `disabledModels` merges by member, so an overlapping visibility edit survives alongside the discovery additions. Detached saves capture explicit persisted top-level deletion intent before reconciliation, so a changed discovery snapshot cannot erase a current disk tombstone by temporarily restoring its key. A defined value reintroduced on disk removes stale deletion authority; ordinary live-config conflict precedence remains unchanged. The last-outcome record lives in `src/codex/catalog-refresh-status.ts` (when the tick finished, the normalized `CatalogDisposition`, whether the served model set changed, consecutive failures, and `reloadRequired` for running Codex sessions) and carries no provider or account detail. Config-first routed-row defaults (`routedCatalogDefaults`, validated in `src/config/schema/routed-catalog-defaults.ts`) follow the [routed catalog row defaults contract](catalog-routed-defaults.md).

## Aggregate request metrics export

`metricsExport` on `src/types/config.ts` is an optional strict object with one optional boolean,
`enabled`. `src/config/feature-flags.ts` treats only literal `true` as enabled; absence, false, or a
malformed persisted value is off. `src/config/schema/config-schema.ts` degrades a malformed hand edit
to absence so an optional monitoring typo cannot discard providers or credentials. The live-write
boundary runs `metricsExportConfigError` in `src/config/diagnostics.ts` before the degrading schema,
so wrong types and unknown nested fields are rejected rather than silently saved. Activation is read when the server process creates its serve options and therefore requires restart; it adds no setting to the live `/api/settings` mutation surface.

`apiSurfaces` and `protocols` on `src/types/config.ts` are parsed by `src/protocols/settings.ts` only; [Protocol Paths](data-planes/protocol-paths.md#settings) owns their schema handling, meaning and the one writer (`PATCH /api/protocols/settings`), including why closing Messages also writes `claudeCode.enabled` through `commitClaudeCodeBlock` (`src/claude/claude-code-block.ts`, the sentinel-stamping block writer every management route uses). The optional boolean `protocols.rollout.geminiNativeAntigravity` defaults off and malformed file policy cannot enable it. See [Native Gemini Inbound](data-planes/gemini-native.md).

Stored Direct substitution follows the [credential identity contract](providers/openai-accounts.md#sidecars-management-and-ui): both synchronous and asynchronous materializers discard the caller account header before applying the stored credential; ordinary native Direct passthrough is unchanged.
Proxy activation and credential-safe CLI output follow [Proxy Configuration](config-proxy.md). The experimental `chatgptDesktop` leaf accepts optional booleans `appServerShim` and `spendCredits`, both default off. Malformed reads disable this leaf; live writes reject malformed values and unknown keys. `src/config/diagnostics.ts` reports the reason a whole `chatgptDesktop` block is dropped on both normal and salvaged reads; salvage retains its fallback source and schema error. Its activation and local executable boundary follow [ChatGPT Desktop](clients/chatgpt-desktop.md). `claudeCode.subagentModelForce` is an optional safe roster-style id. Invalid hand edits degrade with a warning without losing other config; stale but syntactically valid targets remain stored for repair and are skipped at launch. Management force updates are field-scoped against current disk state, preserving concurrent Claude sibling edits. A config absent at request start uses canonical create-only initialization; a racing file or invalid initial state refuses the save, and an existing-file mutation never recreates deleted config. Clearing removes only that leaf. A malformed `asideProfileSync` still loads as `{ allProfiles: false }`, which turns every Aside profile off, so `warnDegradedTopLevelOptIns` in `src/config/load-degrade.ts` now reports it once per load without echoing a key or value.
