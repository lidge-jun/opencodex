/**
 * The state of the last builds that shipped without `update-contract.json`: every store they knew,
 * except those a build may recreate, with the formats they read.
 *
 * This describes published packages. It never changes, also not when src/state/formats.ts does.
 */

/** Stores that hold data or a secret. */
const DATA = [
  "admin-api-token", "advisor-budget", "advisor-hook-registrations", "advisor-mcp-backups",
  "advisor-mcp-entries", "advisor-pending-cleanup", "agy-acp-profile", "agy-delegation-active",
  "anthropic-reset-grant-ledger", "api-key-budgets", "api-key-budgets-migration", "api-key-budgets-unwritten",
  "aside-profile-journal", "aside-profile-maintenance", "aside-profile-records", "aside-profile-snapshots",
  "auth", "auth-invalid-backups", "auth-pre-multiauth", "catalog-backup", "catalog-backup-legacy",
  "cc-switch-import-journal", "claude-command-shim-receipt", "claude-desktop-remote-baseline",
  "claude-desktop-remote-disconnect", "claude-desktop-remote-overwrites", "claude-desktop-remote-state",
  "claude-intercept-ca-cert", "claude-intercept-ca-key", "claude-intercept-proxy-token",
  "claude-no-proxy-receipt", "claude-picker-authority", "claude-picker-authority-init",
  "claude-picker-ca-owner", "claude-picker-linux-trust", "claude-picker-pending-untrust",
  "claude-picker-profile", "claude-usage-admission", "client-link-codex-settings", "client-link-file-originals",
  "client-link-marker", "client-link-native-originals", "client-link-route-intent", "client-link-state",
  "codex-accounts", "codex-accounts-invalid-backups", "codex-app-server-profile",
  "codex-app-server-profile-auth", "codex-app-server-profile-metadata", "codex-cli-update-jobs",
  "codex-cli-update-recovery", "codex-coordinator", "codex-desktop-authority", "codex-desktop-connection",
  "codex-disconnect-recovery", "codex-history-backup", "codex-home-journal", "codex-home-prompt",
  "codex-installation-secret", "codex-integration", "codex-provider-routing", "codex-reset-credit-journal",
  "codex-role-history", "codex-runtime", "codex-shim", "codex-shim-migration", "codex-shim-transaction",
  "companion-settings", "config", "config-invalid-backups", "config-migration-backups", "config-mutation",
  "config-owner", "config-uninstall", "dashboard-sessions", "desktop-cli-record", "grok-acp-profile",
  "grok-acp-profile-metadata", "grok-reset-coupon-ledger", "hub-management-session",
  "integration-cline-pending", "integration-gateway-stash", "integration-journal", "integration-maintenance",
  "integration-records", "integration-snapshots", "kimi-device-id", "lab-automation-config",
  "lab-automation-policy", "lab-automation-routes", "lab-automation-state", "lab-community-bundle",
  "lab-community-revocation", "lab-export", "lab-installation-salt", "lab-ledger", "lab-public-origin",
  "lab-publisher-key", "link-activity-holds", "link-child-catalog-backup", "link-child-codex-owner",
  "link-child-detach-receipt", "link-child-journal", "link-child-key", "link-child-observations",
  "link-child-policy", "link-child-rollback", "link-child-rollback-plan", "link-child-rollback-routing",
  "link-child-routing", "link-child-state", "link-compensation", "link-operations", "link-retirement",
  "link-ssh-capture-control", "link-store", "link-tombstones", "link-ws-run-state", "local-credentials",
  "messaging-remote-enrollment", "messaging-remote-state", "mimo-client-id", "native-profile-journal",
  "native-profile-journal-quarantine", "native-profile-recovery-block", "native-profile-stage-marker",
  "native-profile-stages", "native-profile-vault", "nous-refresh-intent", "oauth-refresh-intent", "orca-route",
  "orphaned-service-tokens", "pending-teardown", "pending-teardown-unreadable", "quota-pool-identity",
  "quota-reset-state", "reasoning-archive", "remote-workspace-device", "remote-workspace-hub",
  "remote-workspace-sessions", "responses-state", "responses-state-delta", "responses-state-spill",
  "route-intent", "route-intent-initial", "route-intent-local-off", "route-intent-receipt",
  "route-intent-unapplied", "runtime-port", "service-api-token", "service-api-token-previous", "service-state",
  "serving-runtimes", "serving-runtimes-seen", "session-inspector-sessions",
  "session-inspector-sessions-legacy", "session-inspector-settings", "spend-ledger", "spend-ledger-salt",
  "storage-restore-pending", "storage-trash-manifest", "storage-trash-satellite", "telemetry-id",
  "telemetry-profile", "telemetry-state", "thought-signature-replay", "thought-signature-salt", "tray-state",
  "update-job", "update-orchestrated", "usage-ledger", "usage-ledger-manifest", "usage-ledger-parts",
  "usage-ledger-pending", "video-handle-key",
];
/** Lock databases and records of running processes. */
const LOCKS = [
  "agy-delegation-lock", "anthropic-reset-grant-lock", "claude-intercept-ca-lock", "claude-picker-ca-lock",
  "claude-remote-tunnels", "client-connect-lock", "client-desktop-lifecycle-lock", "client-disconnect-lock",
  "client-link-apply-lock", "codex-catalog-write-lock", "codex-desktop-authority-lock",
  "codex-desktop-connection-lock", "codex-history-write-lock", "codex-log-guard-lock",
  "desktop-restart-handoff", "lab-public-evidence-lock", "local-credential-observers",
  "local-credential-publication", "native-main-claim", "native-main-owner", "native-profile-lock",
  "owner-registry", "sibling-handoff", "spend-ledger-owner", "tray-heartbeat", "windows-service-mutation-lock",
];
/** Oldest and newest readable format, for the stores that were past format 1. */
const RANGES = {
  "codex-history-backup": [1, 2], "codex-shim": [1, 2], config: [1, 2], "grok-reset-coupon-ledger": [1, 2],
  "native-profile-stage-marker": [2, 2], "responses-state": [1, 2], "service-state": [1, 2],
  "session-inspector-sessions": [1, 2], "thought-signature-replay": [4, 4],
};

const readsOf = id => [id, Object.freeze(Object.hasOwn(RANGES, id) ? RANGES[id] : [1, 1])];
export const PRE_CONTRACT_READS = Object.freeze(Object.fromEntries([...DATA, ...LOCKS].map(readsOf)));

const rowOf = kind => id => [id, Object.freeze({ format: PRE_CONTRACT_READS[id][1], kind })];
/** What a home without a manifest holds. The formats are the ones those builds wrote. */
export const PRE_CONTRACT_HOME = Object.freeze(Object.fromEntries([...DATA.map(rowOf("data")), ...LOCKS.map(rowOf("derived"))]));
