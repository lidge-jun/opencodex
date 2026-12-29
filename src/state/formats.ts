/**
 * Canonical table of the state OpenCodex keeps on disk.
 *
 * One row per store: which format this build writes, the oldest format number a reader must
 * understand to use it, what the data is worth, and what a rollback to an older build may do with it.
 * `src/state/manifest.ts` copies the table into `state-manifest.json`; this module only describes
 * stores, it never opens one.
 *
 * Rules for a row:
 * - `format` is the version the store's own writer stamps today. A store without a version field is 1.
 *   Raise it in the change that makes the owner write a new shape, and never lower it.
 * - `minReader` stays below `format` only when an older reader is known to accept the new shape.
 * - `oldestReadable` is the oldest format this build still accepts, 1 unless the row says otherwise.
 *   Accepting means reading or converting it, or recreating a store that may be rebuilt. The updater
 *   refuses a build whose `oldestReadable` is above what the home holds, so raise it on purpose only.
 * - Do not delete the row of a store that a release has shipped, not even with its feature. Homes keep
 *   the store in their manifest, and the updater may refuse a build that does not know it.
 * - A new store starts at format 1, and then `ocx update` can still go back to a build that does not know
 *   it. If ignoring the file would do harm, check the file before a downgrade. Starting an
 *   authoritative or credential store at format 2 makes the npm updater refuse such a build. An
 *   unknown derived store never blocks a downgrade on that advice, and pnpm, Bun and manual installs
 *   have no such check.
 * - Format 2 does not protect a home without `state-manifest.json` (for example a connected client).
 *   The updater then checks only the fixed pre-contract record. Check the real file wherever ignoring
 *   it would cause harm.
 * - `filename` is relative to `root`. `*` stands for a part chosen at run time.
 *
 * `bun run check:state-registry` fails when a filename literal in `src/` is neither here nor in the
 * checker's list of names that are not stores. Rows without one of the scanned extensions (tokens,
 * salts, keys) are maintained by hand.
 */

/** What the data is worth: only copy of a fact, a secret, or something OpenCodex can recreate. */
export type StateStoreKind = "authoritative" | "credential" | "derived";

/**
 * What a rollback may do with the store.
 * - `keep`: leave the current file in place.
 * - `never`: never replace it from a snapshot. An older token copy can revoke the live login.
 * - `rebuild`: it may be discarded, and its owner recreates it.
 * - `restore`: put the copy taken before the update back.
 */
export type StateStoreRollback = "keep" | "never" | "rebuild" | "restore";

/** Directory a filename is relative to. `runtime` is the per-user runtime directory for locks. */
export type StateStoreRoot = "opencodex-home" | "codex-home" | "user-home" | "runtime";

export interface StateStoreFormat {
  readonly id: string;
  readonly filename: string;
  readonly root: StateStoreRoot;
  readonly format: number;
  readonly minReader: number;
  readonly oldestReadable: number;
  readonly kind: StateStoreKind;
  readonly rollback: StateStoreRollback;
  readonly ownerModule: string;
}

interface RowOptions {
  format?: number;
  minReader?: number;
  oldestReadable?: number;
  root?: StateStoreRoot;
}

function row(
  id: string, filename: string, kind: StateStoreKind, rollback: StateStoreRollback, ownerModule: string,
  { format = 1, minReader = format, oldestReadable = 1, root = "opencodex-home" }: RowOptions = {},
): StateStoreFormat {
  return Object.freeze({ id, filename, root, format, minReader, oldestReadable, kind, rollback, ownerModule });
}

const authoritative = (id: string, filename: string, owner: string, options?: RowOptions): StateStoreFormat =>
  row(id, filename, "authoritative", "keep", owner, options);
const restorable = (id: string, filename: string, owner: string, options?: RowOptions): StateStoreFormat =>
  row(id, filename, "authoritative", "restore", owner, options);
const credential = (id: string, filename: string, owner: string, options?: RowOptions): StateStoreFormat =>
  row(id, filename, "credential", "never", owner, options);
const derived = (id: string, filename: string, owner: string, options?: RowOptions): StateStoreFormat =>
  row(id, filename, "derived", "rebuild", owner, options);
/**
 * Lock databases and records of running processes. No data to lose, but a live process may hold one.
 * runtime-port.json is such a record too; its row is a credential because it carries a live secret.
 */
const coordination = (id: string, filename: string, owner: string, options?: RowOptions): StateStoreFormat =>
  row(id, filename, "derived", "keep", owner, options);

const CODEX_HOME = { root: "codex-home" } as const;
const RUNTIME = { root: "runtime" } as const;

export const STATE_STORE_FORMATS: readonly StateStoreFormat[] = Object.freeze([
  // Configuration and installation ownership.
  authoritative("config", "config.json", "src/config/persist-unlocked.ts", { format: 2 }),
  authoritative("config-mutation", "config-mutation.sqlite", "src/config/mutation-lock.ts"),
  authoritative("config-owner", ".opencodex-owner.json", "src/lib/config-ownership-create.mjs"),
  authoritative("config-uninstall", ".opencodex-uninstall.json", "src/lib/config-ownership-create.mjs"),
  coordination("update-snapshot-manifest", "update-snapshot-manifest.json", "src/update/state-snapshot.mjs"),
  coordination("update-snapshot-complete", "update-snapshot-complete.json", "src/update/state-snapshot.mjs"),
  coordination("update-snapshot-fence", "update-snapshot-fence.json", "src/update/state-restore.mjs"),
  coordination("update-snapshot-receipt", "update-snapshot-receipt.json", "src/update/state-restore.mjs"),
  coordination("container-image", "container-image.json", "docker/state.ts"),
  authoritative("companion-settings", "companion.json", "src/companion/settings.ts"),
  // Kept on a rollback: an older copy could turn a feature back on that someone switched off.
  authoritative("feature-safety", "feature-safety.json", "src/features/feature-safety-store.ts"),

  // Credentials and secrets.
  credential("auth", "auth.json", "src/oauth/store.ts"),
  credential("colab-settings", "colab.json", "src/colab/state.ts"),
  credential("auth-pre-multiauth", "auth.json.pre-multiauth", "src/oauth/store.ts"),
  credential("config-migration-backups", "config.json.pre-*", "src/config/openai-tier-backup.ts"),
  credential("config-invalid-backups", "config.json.invalid-*", "src/config/salvage.ts"),
  credential("auth-invalid-backups", "auth.json.invalid-*", "src/oauth/store.ts"),
  credential("codex-accounts", "codex-accounts.json", "src/codex/account-store.ts"),
  credential("codex-accounts-invalid-backups", "codex-accounts.json.invalid-*", "src/codex/account-store.ts"),
  // Codex writes these, one login per profile, but they sit inside the OpenCodex home.
  credential("codex-app-server-profile-auth", "codex-app-server-profiles/*/auth.json", "src/adapters/codex-app-server/profiles.ts"),
  // Claude Code owns these directories, sign-in included.
  credential("claude-cli-profile-homes", "claude-cli-profiles/*/*", "src/adapters/claude-cli/account-profiles.ts"),
  credential("admin-api-token", "admin-api-token", "src/lib/admin-secrets.ts"),
  credential("service-api-token", "service-api-token", "src/lib/service-secrets.ts"),
  credential("service-api-token-previous", "service-api-token.prev", "src/lib/service-secrets.ts"),
  credential("orphaned-service-tokens", "orphaned-token-*/*", "src/client/orphan-token-recovery.ts"),
  credential("video-handle-key", "video-handle-key", "src/server/video-handle.ts"),
  credential("codex-installation-secret", "codex-installation-secret", "src/codex/installation-id.ts"),
  credential("dashboard-sessions", "dashboard-sessions.json", "src/server/persistent-gui-session.ts"),
  credential("hub-management-session", "hub-management-session.json", "src/client/hub-session.ts"),
  credential("quota-pool-identity", "quota-pool-identity.json", "src/quota-pool/identity.ts"),
  credential("telemetry-profile", "telemetry-profile.json", "src/telemetry/profile/state.ts"),
  credential("remote-workspace-device", "remote-workspace-device.json", "src/remote-control/workspace-device.ts"),
  credential("remote-workspace-hub", "remote-workspace-hub.json", "src/remote-control/workspace-hub.ts"),
  credential("messaging-remote-state", "messaging-remote/state.json", "src/messaging/remote-store.ts"),
  credential("messaging-remote-enrollment", "messaging-remote/enrollment.json", "src/messaging/remote-enrollment.ts"),
  credential("thought-signature-salt", "thought-signature-replay.salt", "src/responses/thought-signature-replay.ts"),
  credential("claude-intercept-ca-key", "claude-intercept/ca.key", "src/claude/intercept/local-ca-files.ts"),
  credential("claude-intercept-ca-cert", "claude-intercept/ca.pem", "src/claude/intercept/local-ca-files.ts"),
  credential("claude-intercept-proxy-token", "claude-intercept/proxy-token", "src/claude/intercept/proxy-auth.ts"),
  credential("codex-desktop-authority", "codex-desktop-compatibility/authority.json", "src/codex/desktop-compatibility/certificate-store.ts"),
  credential("lab-installation-salt", "lab/installation-salt.bin", "src/lab/subject/installation-salt.ts"),
  credential("lab-publisher-key", "lab/publisher-ed25519.pem", "src/lab/paths.ts"),
  credential("native-profile-vault", ".opencodex-native-main-profiles/*.vault.json", "src/codex/native-profile-store.ts", CODEX_HOME),
  credential("native-profile-journal", ".opencodex-native-main-profiles/*.journal.json", "src/codex/native-profile-store.ts", CODEX_HOME),
  credential("native-profile-journal-quarantine", ".opencodex-native-main-profiles/*.journal.quarantine-*.json", "src/codex/native-profile-manager.ts", CODEX_HOME),
  credential("native-profile-recovery-block", ".opencodex-native-main-profiles/*.recovery-block.json", "src/codex/native-profile-store.ts", CODEX_HOME),
  credential("native-profile-stages", ".opencodex-native-main-profiles/*.stages.json", "src/codex/native-profile-stage-store.ts", CODEX_HOME),
  credential("native-profile-stage-marker", "native-main-profile-staging/*/*/stage.json", "src/codex/native-profile-manager.ts", { format: 2, oldestReadable: 2 }),

  // Credential coordination. None of these holds a credential value.
  authoritative("local-credentials", "local-credentials.json", "src/local-credentials/generation.ts"),
  coordination("local-credential-publication", "local-credential-publication.sqlite", "src/local-credentials/publication-fence.ts"),
  coordination("codex-401-claims", "codex-401-claims/*.sqlite", "src/codex/refresh-grant-state.ts"),
  coordination("local-credential-observers", "local-credential-observers/*.sqlite", "src/local-credentials/observation-lease.ts"),
  // One token exchange under way or interrupted (OCP1). An older build cannot read the records, so
  // src/update/credential-drain.mjs empties them before a downgrade.
  credential("credential-wal", "credential-wal/*.json", "src/oauth/credential-protocol/wal.ts"),
  coordination("credential-lease", "credential-lease/*.sqlite", "src/oauth/credential-protocol/lease.ts"),
  authoritative("credential-retired", "credential-retired.sqlite", "src/oauth/credential-protocol/retired.ts"),
  derived("credential-refresh-stats", "credential-refresh-stats.sqlite", "src/oauth/credential-protocol/stats.ts"),
  authoritative("credential-drain-journal", "credential-drain-journal.json", "src/oauth/drain-pauses.ts"),
  authoritative("oauth-refresh-intent", "auth.refresh.*.lock.json", "src/oauth/refresh-intent.ts"),
  authoritative("nous-refresh-intent", ".nous-refresh-intent/*.json", "src/oauth/nous.ts"),

  // Spend, usage and quota.
  authoritative("spend-ledger", "spend-ledger.jsonl", "src/lib/spend-reservation-ledger.ts"),
  authoritative("colab-runtimes", "colab-runtimes.json", "src/colab/ledger.ts"),
  credential("spend-ledger-salt", "spend-ledger.salt", "src/lib/spend-reservation-ledger.ts"),
  coordination("owned-processes-unlocked", "owned-processes-*.json", "src/runtime/owned-processes.ts"),
  coordination("owned-processes", "owned-processes.json", "src/runtime/owned-processes.ts"),
  // The one-writer lock of the home. Its database also holds the writer epoch, which must never go back.
  coordination("home-lease", "home-lease.sqlite", "src/runtime/home-lease.ts"),
  coordination("home-lease-descriptor", "home-lease.json", "src/runtime/home-lease-descriptor.ts"),
  coordination("spend-ledger-owner", "spend-ledger-owner.sqlite", "src/lib/spend-ledger-owner.ts"),
  authoritative("usage-ledger", "usage.jsonl", "src/usage/ledger-file.ts"),
  authoritative("usage-ledger-pending", "usage-segments/*-*.*.pending.jsonl", "src/usage/ledger-layout.ts"),
  authoritative("usage-ledger-parts", "usage-segments/*-*.*.jsonl.zst", "src/usage/ledger-part.ts"),
  authoritative("usage-ledger-manifest", "usage-segments/manifest.json", "src/usage/ledger-layout.ts"),
  derived("colab-plans", "colab-plans.json", "src/oauth/colab-plans.ts"),
  derived("usage-ledger-status", "usage-segments/status.json", "src/usage/ledger-compaction.ts"),
  derived("usage-filter-index", "usage-filter-index.sqlite", "src/usage/filter-index-contract.ts", { format: 7 }),
  derived("usage-totals-cache", "usage-totals-cache.json", "src/usage/saved-totals.ts"),
  derived("usage-debug", "usage-debug.jsonl", "src/usage/debug.ts"),
  derived("cache-debug", "cache-debug.jsonl", "src/usage/cache-diagnostic.ts"),
  derived("price-catalog-cache", "price-catalog-cache.json", "src/usage/price-catalog.ts"),
  derived("routing-history", "routing-history.sqlite", "src/routing/history/schema.ts", { format: 5 }),
  derived("routing-history-kept", "routing-history-v*.sqlite", "src/routing/history/index-files.ts", { format: 5, minReader: 1 }),
  authoritative("api-key-budgets", "api-key-budgets.sqlite", "src/server/api-key-budgets/store.ts"),
  authoritative("api-key-budgets-unwritten", "api-key-budgets.unwritten.json", "src/server/api-key-budgets/runtime.ts"),
  authoritative("api-key-budgets-migration", "api-key-budgets.migration.json", "src/server/api-key-budgets/runtime.ts"),
  derived("api-key-cooldowns", "api-key-cooldowns.json", "src/providers/api-key-cooldown-store.ts"),
  authoritative("advisor-budget", "advisor-budget.sqlite", "src/advisor/budget.ts"),
  derived("codex-quota-cache", "codex-quota-cache.json", "src/codex/quota.ts"),
  derived("provider-account-quota-cache", "provider-account-quota-cache.json", "src/providers/account-quota-disk.ts"),
  authoritative("quota-reset-state", "quota-reset-state.json", "src/quota/reset-seen-store.ts"),
  authoritative("codex-reset-credit-journal", "reset-credit-auto-redeem.json", "src/codex/reset-credit-auto-redeem.ts"),
  authoritative("anthropic-reset-grant-ledger", "*-reset-grant-ledger.json", "src/providers/anthropic-reset-grant-ledger.ts"),
  coordination("anthropic-reset-grant-lock", "*-reset-grant-ledger.json.lock.sqlite", "src/providers/anthropic-reset-grant-ledger.ts"),
  authoritative("grok-reset-coupon-ledger", "grok-reset-coupon-ledger.json", "src/grok/reset-coupon-ledger.ts", { format: 2 }),
  authoritative("claude-usage-admission", "claude-usage-admission.json", "src/providers/claude-cli-usage-state.ts"),
  authoritative("claude-cli-profile-quotas", "claude-cli-profile-quotas.json", "src/providers/claude-cli-usage-state.ts"),
  derived("jev-quota-pacing-history", "jev-quota-pacing-history.json", "src/combos/jev-quota-pacing-history.ts"),
  derived("combo-cooldowns", "combo-cooldowns.json", "src/combos/cooldown-store.ts"),

  // Conversation continuity.
  authoritative("responses-state", "responses-state.json", "src/responses/state.ts", { format: 2 }),
  authoritative("responses-state-delta", "responses-state.json.delta.jsonl", "src/responses/state/delta-journal.ts"),
  authoritative("responses-state-spill", "responses-state-spill/*.*.*.*.*.spill.json", "src/responses/spill-store.ts"),
  authoritative("thought-signature-replay", "thought-signature-replay.json", "src/responses/thought-signature-replay.ts", { format: 4, oldestReadable: 4 }),
  authoritative("reasoning-archive", "reasoning-archive/reasoning-*.md", "src/responses/reasoning-retention.ts"),
  derived("antigravity-replay", "antigravity-replay.json", "src/adapters/google-antigravity-replay.ts"),
  derived("codex-affinity", "codex-affinity.sqlite", "src/codex/routing/thread-affinity-store.ts"),
  derived("anthropic-affinity", "anthropic-affinity-*.json", "src/oauth/anthropic-session-affinity-store.ts"),
  authoritative("session-inspector-settings", "session-inspector/settings.json", "src/session-inspector/store.ts"),
  authoritative("session-inspector-sessions", "session-inspector/sessions/*.json.gz", "src/session-inspector/store.ts", { format: 2 }),
  authoritative("session-inspector-sessions-legacy", "session-inspector/sessions/*.json", "src/session-inspector/store.ts"),

  // Provider and model metadata.
  derived("antigravity-wire", "antigravity-wire-*.json", "src/providers/antigravity-wire-snapshot.ts"),
  derived("azure-model-metadata-cache", "azure-model-metadata-cache.json", "src/providers/azure-model-metadata.ts"),
  derived("reasoning-metadata-cache", "reasoning-metadata-cache.json", "src/providers/reasoning-metadata.ts", { format: 2 }),
  derived("reasoning-support-cache", "reasoning-support-cache.json", "src/providers/reasoning-metadata.ts", { format: 2 }),
  derived("kiro-models", "kiro-models-*.json", "src/providers/kiro-model-catalog.ts"),
  authoritative("kimi-device-id", "kimi-device-id", "src/oauth/kimi.ts"),
  authoritative("mimo-client-id", "mimo-client-id", "src/adapters/mimo-free.ts"),
  derived("live-model-ids", "live-model-ids.json", "src/codex/live-model-ids.ts"),
  derived("discovered-native-models", "discovered-native-models.json", "src/codex/catalog/discovered-natives.ts"),
  authoritative("cc-switch-import-journal", "cc-switch-provider-import-journal.json", "src/providers/cc-switch-import.ts"),

  // Codex integration.
  authoritative("catalog-backup-legacy", "catalog-backup.json", "src/codex/catalog/catalog-read.ts"),
  authoritative("catalog-backup", "catalog-backup-*.json", "src/codex/catalog/catalog-read.ts"),
  authoritative("codex-history-backup", "codex-history-backup-*.json", "src/codex/history-provider.ts", { format: 2 }),
  authoritative("codex-provider-routing", "codex-provider-routing-*.json", "src/codex/provider-routing.ts"),
  authoritative("codex-integration", "integrations/codex.json", "src/codex/integration-record.ts"),
  authoritative("codex-runtime", "codex-runtime.json", "src/codex/runtime.ts"),
  derived("codex-runtime-clamp", "codex-runtime-clamp.json", "src/codex/runtime.ts"),
  authoritative("codex-shim", "codex-shim.json", "src/codex/shim-state-file.ts", { format: 2 }),
  authoritative("codex-shim-migration", "codex-shim.migration.json", "src/codex/shim-migration.ts"),
  authoritative("codex-shim-transaction", "codex-shim.transaction.json", "src/codex/shim-overlay.ts"),
  authoritative("codex-cli-update-jobs", "codex-cli-update-jobs/jobs.json", "src/codex/cli-update-job.ts"),
  authoritative("codex-desktop-connection", "codex-desktop-compatibility/connection.json", "src/codex/desktop-compatibility/connection-store.ts"),
  coordination("codex-desktop-connection-lock", "codex-desktop-compatibility/connection-publication.sqlite", "src/codex/desktop-compatibility/connection-store.ts"),
  coordination("codex-desktop-authority-lock", "codex-desktop-compatibility/authority-publication.sqlite", "src/codex/desktop-compatibility/certificate-store.ts"),
  coordination("desktop-restart-handoff", "desktop-restart-handoff-*-*.json", "src/codex/desktop-app/handoff.ts"),
  coordination("sibling-handoff", "sibling-handoff-*.json", "src/codex/sibling-handoff.ts"),
  authoritative("codex-app-server-profile", "codex-app-server-selected-profile", "src/adapters/codex-app-server/profiles.ts"),
  authoritative("codex-app-server-profile-metadata", "codex-app-server-profile-meta.json", "src/adapters/codex-app-server/profiles.ts"),
  authoritative("grok-acp-profile", "grok-acp-selected-account", "src/adapters/grok-acp/profiles.ts"),
  authoritative("grok-acp-profile-metadata", "grok-acp-profile-meta.json", "src/adapters/grok-acp/profiles.ts"),
  authoritative("claude-cli-settings", "claude-cli-settings.json", "src/adapters/claude-cli/account-profiles.ts"),
  authoritative("claude-cli-tool-call-owners", "claude-cli-tool-call-owners.json", "src/adapters/claude-cli/tool-call-owners.ts"),
  authoritative("vibe-acp-profile", "vibe-acp-selected-account", "src/adapters/vibe-acp/profiles.ts"),
  authoritative("vibe-acp-profile-metadata", "vibe-acp-profiles-meta.json", "src/adapters/vibe-acp/profiles.ts"),
  authoritative("vibe-acp-settings", "vibe-acp-settings.json", "src/adapters/vibe-acp/settings.ts"),
  authoritative("agy-acp-profile", "agy-acp-selected-account", "src/adapters/agy-acp/profiles.ts"),
  authoritative("codex-home-journal", "opencodex-journal.json", "src/codex/journal.ts", CODEX_HOME),
  // An interrupted connect or restore. They hold texts of config.toml and the journal, and older builds ignore them.
  credential("codex-home-change", "opencodex-change.json", "src/codex/change-record.ts", CODEX_HOME),
  credential("codex-home-restore", "opencodex-restore.json", "src/codex/restore-record.ts", CODEX_HOME),
  coordination("codex-home-change-done", "opencodex-change-done-*.json", "src/codex/change-record.ts", CODEX_HOME),
  coordination("codex-home-restore-done", "opencodex-restore-done-*.json", "src/codex/restore-record.ts", CODEX_HOME),
  coordination("codex-home-restore-failed", "opencodex-restore-failed-*.json", "src/codex/restore-record.ts", CODEX_HOME),
  derived("codex-home-catalog", "opencodex-catalog.json", "src/codex/paths.ts", CODEX_HOME),
  derived("codex-home-catalog-audit", "opencodex-catalog-audit.jsonl", "src/codex/catalog/write-audit.ts", CODEX_HOME),
  authoritative("codex-home-prompt", "opencodex-prompt.json", "src/codex/prompt-layers/paths.ts", CODEX_HOME),
  credential("codex-disconnect-recovery", ".ocx-disconnect-recovery-*/snapshot.json", "src/codex/journal-config-restore.ts", CODEX_HOME),
  coordination("native-main-claim", ".opencodex-native-main.claim.sqlite", "src/codex/native-main-claim.ts", CODEX_HOME),
  coordination("native-main-owner", ".opencodex-native-main.owner.sqlite", "src/codex/native-main-owner.ts", CODEX_HOME),
  coordination("native-profile-lock", ".opencodex-native-profile.lock.sqlite", "src/codex/native-profile-store.ts", CODEX_HOME),
  authoritative("storage-trash-manifest", ".trash/*/manifest.json", "src/storage/cleanup/restore.ts", CODEX_HOME),
  authoritative("storage-trash-satellite", ".trash/*/satellite-backup.json", "src/storage/cleanup/satellite.ts", CODEX_HOME),
  authoritative("storage-restore-pending", ".trash/*/restore-pending.json", "src/storage/cleanup/pending.ts", CODEX_HOME),
  authoritative("codex-coordinator", "native-write-locks/*.sqlite", "src/codex/transition-state.ts", RUNTIME),
  coordination("codex-catalog-write-lock", "catalog-write-locks/*.sqlite", "src/codex/user-identity.ts", RUNTIME),
  coordination("codex-history-write-lock", "history-write-locks/*.sqlite", "src/codex/user-identity.ts", RUNTIME),
  coordination("codex-log-guard-lock", "log-guard-locks/*.sqlite", "src/codex/log-guard/lock.ts", RUNTIME),

  authoritative("codex-role-history", "integrations/codex-agent-roles.jsonl", "src/codex/role-model-history.ts"),
  authoritative("codex-cli-update-recovery", "codex-cli-update-recovery/*.json", "src/codex/cli-update-recovery.ts"),

  // Claude integration.
  authoritative("claude-no-proxy-receipt", "opencodex-no-proxy.json", "src/claude/intercept/settings-no-proxy.ts"),
  authoritative("claude-settings-change", "opencodex-settings-change.json", "src/claude/intercept/settings-change.ts"),
  authoritative("claude-command-shim-receipt", "claude-shim/receipt.json", "src/claude/command-shim.ts"),
  coordination("claude-intercept-ca-lock", "claude-intercept/ca-publication.sqlite", "src/claude/intercept/local-ca.ts"),
  derived("claude-cli-picker-models", "claude-intercept/cli-picker-models.json", "src/claude/intercept/cli-picker.ts"),
  // Published pre-contract builds report this store. Keep its format readable across updates,
  // but no PID from this retired file is evidence for signalling a child.
  coordination("claude-remote-tunnels", "claude-intercept/remote-tunnels.json", "src/runtime/owned-processes.ts"),
  authoritative("claude-picker-authority", "claude-picker/authority.json", "src/claude/intercept/picker-ca-persistence.ts"),
  authoritative("claude-picker-authority-init", "claude-picker/authority-init.json", "src/claude/intercept/picker-ca-persistence.ts"),
  authoritative("claude-picker-ca-owner", "claude-picker/ca-owner.json", "src/claude/intercept/picker-ca.ts"),
  authoritative("claude-picker-pending-untrust", "claude-picker/pending-untrust.json", "src/claude/intercept/picker-ca.ts"),
  authoritative("claude-picker-linux-trust", "claude-picker/linux-trust-store.json", "src/claude/intercept/picker-ca.ts"),
  authoritative("claude-picker-profile", "claude-picker/profile-state.json", "src/claude/desktop-picker-profile.ts"),
  derived("claude-picker-models", "claude-picker/models.json", "src/claude/intercept/picker-runtime.ts"),
  coordination("claude-picker-ca-lock", "claude-picker/ca.lock.sqlite", "src/claude/intercept/picker-ca.ts"),
  authoritative("claude-desktop-remote-state", "desktop-remote/state.json", "src/claude/desktop-remote-store-state.ts"),
  credential("claude-desktop-remote-baseline", "desktop-remote/baseline.json", "src/claude/desktop-remote-store-artifact.ts"),
  authoritative("claude-desktop-remote-disconnect", "desktop-remote/disconnect.json", "src/claude/desktop-remote-store-state.ts"),
  credential("claude-desktop-remote-overwrites", "desktop-remote/overwrites/*.json", "src/claude/desktop-remote-store-artifact.ts"),

  // Other client integrations.
  authoritative("integration-records", "integrations/records.json", "src/integrations/ownership.ts"),
  authoritative("integration-journal", "integrations/journal.jsonl", "src/integrations/journal.ts"),
  authoritative("integration-maintenance", "integrations/maintenance.json", "src/integrations/journal.ts"),
  credential("integration-snapshots", "integrations/snapshots/*/*", "src/integrations/journal.ts"),
  // A change that was interrupted, with the client file before and after it. A copy that could not be read is kept.
  credential("integration-pending", "integrations/pending-*-*.json", "src/integrations/journal.ts"),
  credential("integration-pending-corrupt", "integrations/pending-*-*.json.corrupt", "src/integrations/journal.ts"),
  authoritative("aside-profile-records", "integrations/aside-profiles/*/records.json", "src/integrations/aside-profile-context.ts"),
  authoritative("aside-profile-journal", "integrations/aside-profiles/*/journal.jsonl", "src/integrations/aside-profile-context.ts"),
  authoritative("aside-profile-maintenance", "integrations/aside-profiles/*/maintenance.json", "src/integrations/aside-profile-context.ts"),
  credential("aside-profile-snapshots", "integrations/aside-profiles/*/snapshots/*/*", "src/integrations/aside-profile-context.ts"),
  credential("aside-profile-pending", "integrations/aside-profiles/*/pending-*-*.json", "src/integrations/aside-profile-context.ts"),
  credential("aside-profile-pending-corrupt", "integrations/aside-profiles/*/pending-*-*.json.corrupt", "src/integrations/aside-profile-context.ts"),
  credential("hermes-profile-pending", "integrations/hermes-profiles/*/pending-*-*.json", "src/integrations/hermes-profiles.ts"),
  credential("hermes-profile-pending-corrupt", "integrations/hermes-profiles/*/pending-*-*.json.corrupt", "src/integrations/hermes-profiles.ts"),
  credential("integration-cline-pending", "integrations/cline-pending-*.json", "src/integrations/cline-io.ts"),
  credential("integration-gateway-stash", "gateway-clients/*.json", "src/integrations/gateway-clients/io.ts"),
  authoritative("advisor-hook-registrations", "advisor-hook-registrations.json", "src/advisor/client-mcp.ts"),
  authoritative("advisor-mcp-entries", "advisor-mcp-entries.json", "src/advisor/client-mcp.ts"),
  authoritative("colab-client-entries", "colab-client-entries.json", "src/colab/client-connect.ts"),
  credential("advisor-mcp-backups", "advisor-mcp-backups/*/*.bak", "src/advisor/client-mcp.ts"),
  credential("colab-client-backups", "colab-client-backups/*/*.bak", "src/colab/client-connect.ts"),
  authoritative("advisor-pending-cleanup", "advisor-pending-cleanup.json", "src/advisor/client-mcp.ts"),
  authoritative("orca-route", "orca-route.json", "src/clients/orca/launcher.ts"),
  authoritative("agy-delegation-active", "agy-delegation-locks/active.json", "src/agy-delegation/lock.ts"),
  coordination("agy-delegation-lock", "agy-delegation-locks/lock.sqlite", "src/agy-delegation/lock.ts"),

  // Route intent.
  authoritative("route-intent", "route-intent.json", "src/routing/route-intent-state.ts"),
  authoritative("route-intent-local-off", "route-intent/local-off.json", "src/integrations/route-intent-state.ts"),
  authoritative("route-intent-receipt", "route-intent/receipt.json", "src/integrations/route-intent-state.ts"),
  authoritative("route-intent-unapplied", "route-intent/unapplied.json", "src/integrations/route-intent-state.ts"),
  authoritative("route-intent-initial", "route-intent/initial-*.json", "src/integrations/route-intent-initial.ts"),

  // Remote Link. The Child's connection and the local originals saved for it name one link, so a
  // rollback has to put them back together.
  restorable("client-link-state", "link/client-link.json", "src/client/link-state.ts"),
  restorable("client-link-marker", "link/child-initiated.json", "src/client/link-state.ts"),
  restorable("client-link-codex-settings", "link/home-codex-settings.json", "src/client/link-home.ts"),
  restorable("client-link-route-intent", "link/home-route-intent.json", "src/client/link-home.ts"),
  restorable("client-link-file-originals", "link/file-intent-originals.json", "src/client/route-intent-file-originals.ts"),
  restorable("client-link-native-originals", "link/native-intent-originals.json", "src/client/route-intent-native-originals.ts"),
  coordination("client-link-apply-lock", "link/apply-lock.sqlite", "src/client/link-home.ts"),
  coordination("client-desktop-lifecycle-lock", "client-desktop-lifecycle.sqlite", "src/client/lifecycle-lock.ts", RUNTIME),
  coordination("client-connect-lock", "client-connect-attempt.sqlite", "src/client/lifecycle-lock.ts", RUNTIME),
  coordination("client-disconnect-lock", "client-disconnect-attempt.sqlite", "src/client/lifecycle-lock.ts", RUNTIME),
  derived("hub-state", "hub-state.json", "src/client/hub-state.ts"),
  authoritative("link-store", "link/links.json", "src/link/store.ts"),
  authoritative("link-tombstones", "link/tombstones.json", "src/link/tombstones.ts"),
  authoritative("link-retirement", "link/retirement-*.json", "src/link/retirement.ts"),
  authoritative("link-operations", "link/operations.json", "src/link/operations-journal.ts"),
  authoritative("link-compensation", "link/compensation.json", "src/link/compensation.ts"),
  authoritative("link-child-policy", "link/child-policy.json", "src/link/child-policy.ts"),
  // Also holds the updates that must not be retried.
  authoritative("link-child-observations", "link/child-observations.json", "src/link/child-observations.ts"),
  // A damaged one, kept until an operator deletes it: a Home downgrade is refused while it is there.
  authoritative("link-child-observations-damaged", "link/child-observations.json.damaged-*", "src/link/child-observations.ts"),
  // Empty, one per link: an answer of that Child is not stored yet, so a Home downgrade is refused.
  authoritative("link-child-observations-unsettled", "link/child-observations.json.unsettled-*", "src/link/child-observations.ts"),
  authoritative("link-activity-holds", "link/activity-holds.json", "src/link/ws-activity-holds.ts"),
  authoritative("link-ws-run-state", "link/ws-run-state.json", "src/link/ws-activity-holds.ts"),
  derived("link-diagnostics", "link/diagnostics.jsonl", "src/link/diagnostics.ts"),
  authoritative("link-ssh-capture-control", "link/ssh-capture/control.json", "src/link/ssh-capture.ts"),
  derived("link-ssh-capture", "link/ssh-capture/ssh-*.jsonl", "src/link/ssh-capture.ts"),

  // The separate ocx-child binary keeps its connection here. The files describe one attachment.
  restorable("link-child-state", "child/state.json", "native/ocx-child/src/state.rs"),
  // The current key, which the Home may have replaced since the snapshot. A restored link-child-state
  // names the key by fingerprint, so a rollback has to compare the two before the child can serve.
  credential("link-child-key", "child/link-key", "native/ocx-child/src/state.rs"),
  restorable("link-child-journal", "child/codex-journal.json", "native/ocx-child/src/journal.rs"),
  restorable("link-child-routing", "child/codex-routing.json", "native/ocx-child/src/codex_routing.rs"),
  restorable("link-child-rollback", "child/attach-rollback.json", "native/ocx-child/src/state.rs"),
  restorable("link-child-rollback-routing", "child/attach-rollback-routing.json", "native/ocx-child/src/state.rs"),
  restorable("link-child-rollback-plan", "child/attach-rollback-plan.json", "native/ocx-child/src/attach_plan.rs"),
  restorable("link-child-catalog-backup", "child/last-catalog.json", "native/ocx-child/src/state.rs"),
  restorable("link-child-codex-owner", ".ocx-child-owner.json", "native/ocx-child/src/codex_home.rs", CODEX_HOME),
  authoritative("link-child-detach-receipt", "link-receipts/*.json", "native/ocx-child/src/cli.rs"),

  // Remote workspace.
  authoritative("remote-workspace-sessions", "remote-workspace-sessions.json", "src/remote-control/workspace-sessions.ts"),

  // Service, process and update lifecycle.
  credential("runtime-port", "runtime-port.json", "src/config/process-state.ts"),
  authoritative("pending-teardown", "pending-teardown-*.json", "src/config/pending-teardown.ts"),
  authoritative("pending-teardown-unreadable", "pending-teardown-*.unreadable.json", "src/config/pending-teardown.ts"),
  authoritative("service-state", "service-state.json", "src/service/state.ts", { format: 2 }),
  derived("service-start-refusals", "service-start-refusals.json", "src/service/start-refusal-backoff.ts"),
  derived("service-health-recovery", "service-health-recovery.json", "src/service/health-sentinel-launch.ts"),
  authoritative("serving-runtimes", "serving-runtimes.json", "src/config/serving-runtimes.ts"),
  coordination("owner-registry", ".opencodex/ocx-homes/*.json", "src/config/owner-registry.ts", { root: "user-home" }),
  // Older builds drop records from serving-runtimes.json; this file is the only copy of what they dropped.
  authoritative("serving-runtimes-seen", "serving-runtimes-seen.json", "src/config/serving-runtimes.ts"),
  coordination("windows-service-mutation-lock", "windows-service-mutation.sqlite", "src/lib/windows-service-mutation-lock.ts", RUNTIME),
  coordination("tray-heartbeat", "tray-heartbeat.json", "src/tray/windows.ts"),
  authoritative("tray-state", "tray-state.json", "src/tray/windows.ts"),
  authoritative("desktop-cli-record", ".opencodex-desktop/cli.json", "src/lib/desktop-cli-record.mjs", { root: "user-home" }),
  derived("update-notice", "version.json", "src/update/notify.ts"),
  authoritative("update-job", "update-job.json", "src/update/job.ts"),
  authoritative("update-orchestrated", "update-orchestrated.json", "src/update/orchestrated-session.mjs"),
  authoritative("update-activation-journal", "update/journal.json", "src/update/activation-journal.mjs"),
  authoritative("engine-activation-journal", "update/engine-switch.json", "src/update/activation-journal.mjs"),

  // Telemetry.
  authoritative("telemetry-id", "telemetry-id.json", "src/telemetry/install-id.ts"),
  authoritative("telemetry-state", "telemetry-state.json", "src/telemetry/state.ts"),

  // Compatibility Lab (opt-in).
  authoritative("lab-ledger", "lab/compatibility.jsonl", "src/lab/paths.ts"),
  derived("lab-projection", "lab/compatibility.sqlite", "src/lab/projection/schema.ts", { format: 3 }),
  authoritative("lab-automation-config", "lab/automation-config.json", "src/lab/automation/config-persistence.ts"),
  authoritative("lab-automation-policy", "lab/automation-policy.json", "src/lab/automation/persistence.ts"),
  authoritative("lab-automation-routes", "lab/automation-routes.json", "src/lab/automation/persistence.ts"),
  authoritative("lab-automation-state", "lab/automation-state.json", "src/lab/automation/persistence.ts"),
  authoritative("lab-public-origin", "lab/public-origin-v1/origin-*-*.json", "src/lab/public/origin.ts"),
  authoritative("lab-community-bundle", "lab/community/bundle-*-*.json", "src/lab/public/community-files.ts"),
  authoritative("lab-community-revocation", "lab/community/revocation-*.json", "src/lab/public/community-files.ts"),
  authoritative("lab-export", "lab/export/*.json", "src/lab/public/storage.ts"),
  coordination("lab-public-evidence-lock", "lab/public-evidence-mutation.sqlite", "src/lab/public/mutation-lock.ts"),
]);
