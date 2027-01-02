import { LOCAL_ACCOUNT_SWITCH_PATHS } from "../../src/lib/local-account-switch-capability";
import { LOCAL_MANAGEMENT_READ_PATHS } from "../../src/lib/local-management-capability";
import type { ManagementRoute } from "../../src/server/management/route-registry";
import {
  routeKey,
  type ManagementRouteAuth,
  type ManagementRouteLedger,
  type ManagementRouteLedgerEntry,
  type NonRegistryRouteEntry,
  type RouteEngine,
  type RoutePhase,
} from "./management-route-ledger";

interface RouteClassification {
  readonly phase: RoutePhase;
  readonly engine: RouteEngine;
  readonly blockerId?: string;
  readonly pending?: readonly string[];
}

const LOCAL_READ_PATH_SET = new Set<string>(Object.values(LOCAL_MANAGEMENT_READ_PATHS));
const ACCOUNT_SWITCH_PATH_SET = new Set<string>(LOCAL_ACCOUNT_SWITCH_PATHS);

const MODULE_CLASSIFICATIONS: Readonly<Record<string, RouteClassification>> = {
  "codex/auth-api/routes": { phase: "15", engine: "ts" },
  "codex/main-device-reauth-api": { phase: "15", engine: "ts" },
  "codex/native-profile-api": { phase: "15", engine: "ts" },
  "server/management-api": { phase: "13", engine: "ts" },
  "server/management/account-diagnostics-routes": { phase: "15", engine: "ts" },
  "server/management/advisor-routes": { phase: "13", engine: "ts" },
  "server/management/agent-claude-code-read-route": { phase: "13", engine: "ts" },
  "server/management/agent-claude-code-routes": { phase: "13", engine: "ts" },
  "server/management/agent-desktop-apply-route": { phase: "13", engine: "ts" },
  "server/management/agent-desktop-routes": { phase: "13", engine: "ts" },
  "server/management/agent-effort-routes": { phase: "13", engine: "ts" },
  "server/management/agent-feature-routes": { phase: "13", engine: "ts" },
  "server/management/agent-grok-routes": { phase: "13", engine: "ts" },
  "server/management/agent-injection-routes": { phase: "13", engine: "ts" },
  "server/management/agent-subagent-routes": { phase: "13", engine: "ts" },
  "server/management/agy-account-routes": { phase: "15", engine: "ts" },
  "server/management/anthropic-reset-grant-routes": { phase: "15", engine: "ts" },
  "server/management/aside-profile-routes": { phase: "13", engine: "ts" },
  "server/management/claude-cli-account-routes": { phase: "15", engine: "ts" },
  "server/management/claude-desktop-picker-routes": { phase: "13", engine: "ts" },
  "server/management/claude-first-party-preview-routes": { phase: "13", engine: "ts" },
  "server/management/claude-intercept-routes": { phase: "16", engine: "ts" },
  "server/management/claude-remote-routes": { phase: "16", engine: "ts" },
  "server/management/codex-agent-role-routes": { phase: "13", engine: "ts" },
  "server/management/codex-app-server-routes": { phase: "15", engine: "ts" },
  "server/management/codex-cli-update-routes": { phase: "13", engine: "ts" },
  "server/management/codex-prompt-routes": { phase: "13", engine: "ts" },
  "server/management/codex-role-history-routes": { phase: "13", engine: "ts" },
  "server/management/combo-delete-routes": { phase: "13", engine: "ts" },
  "server/management/combo-read-routes": { phase: "13", engine: "ts" },
  "server/management/combo-suggestion-routes": { phase: "13", engine: "ts" },
  "server/management/combo-verify-routes": { phase: "13", engine: "ts" },
  "server/management/combo-write-routes": { phase: "13", engine: "ts" },
  "server/management/companion-routes": { phase: "13", engine: "ts" },
  "server/management/config-action-routes": { phase: "13", engine: "ts" },
  "server/management/config-mutation-settings-routes": { phase: "13", engine: "ts" },
  "server/management/config-read-routes": { phase: "13", engine: "ts" },
  "server/management/config-settings-routes": { phase: "13", engine: "ts" },
  "server/management/connection-status-routes": { phase: "13", engine: "ts" },
  "server/management/cursor-integration-routes": { phase: "13", engine: "ts" },
  "server/management/decision-routes": { phase: "15", engine: "ts" },
  "server/management/desktop-authorization": { phase: "blocked", engine: "blocked", blockerId: "desktop-compatibility" },
  "server/management/desktop-compatibility-routes": { phase: "blocked", engine: "blocked", blockerId: "desktop-compatibility" },
  "server/management/desktop-compatibility-runtime-routes": { phase: "blocked", engine: "blocked", blockerId: "desktop-compatibility" },
  "server/management/desktop-compatibility-settings-routes": { phase: "blocked", engine: "blocked", blockerId: "desktop-compatibility" },
  "server/management/fallback-routes": { phase: "13", engine: "ts" },
  "server/management/feature-safety-routes": { phase: "13", engine: "ts" },
  "server/management/gateway-client-routes": { phase: "13", engine: "ts" },
  "server/management/grok-acp-routes": { phase: "15", engine: "ts" },
  "server/management/grok-coupon-routes": { phase: "15", engine: "ts" },
  "server/management/grok-legacy-oauth-routes": { phase: "15", engine: "ts" },
  "server/management/hermes-profile-routes": { phase: "13", engine: "ts" },
  "server/management/integration-routes": { phase: "13", engine: "ts" },
  "server/management/lab-automation-routes": { phase: "blocked", engine: "blocked", blockerId: "lab-automation" },
  "server/management/lab-routes": { phase: "blocked", engine: "blocked", blockerId: "lab-automation" },
  "server/management/link-child-ops-routes": { phase: "16", engine: "ts" },
  "server/management/link-operation": { phase: "16", engine: "ts" },
  "server/management/link-routes": { phase: "16", engine: "ts" },
  "server/management/logs-usage-routes": { phase: "13", engine: "ts" },
  "server/management/low-quota-routes": { phase: "15", engine: "ts" },
  "server/management/metrics-routes": { phase: "14", engine: "ts" },
  "server/management/model-alias-routes": { phase: "13", engine: "ts" },
  "server/management/model-catalog-routes": { phase: "13", engine: "ts" },
  "server/management/model-client-config-routes": { phase: "13", engine: "ts" },
  "server/management/model-custom-routes": { phase: "13", engine: "ts" },
  "server/management/model-discovery-routes": { phase: "13", engine: "ts" },
  "server/management/model-selection-routes": { phase: "13", engine: "ts" },
  "server/management/model-settings-routes": { phase: "13", engine: "ts" },
  "server/management/native-integration-routes": { phase: "13", engine: "ts" },
  "server/management/native-reasoning-retention-routes": { phase: "13", engine: "ts" },
  "server/management/oauth-account-login-routes": { phase: "15", engine: "ts" },
  "server/management/oauth-account-mutation-routes": { phase: "15", engine: "ts" },
  "server/management/oauth-account-pool-routes": { phase: "13", engine: "ts" },
  "server/management/oauth-account-probe-routes": { phase: "15", engine: "ts" },
  "server/management/oauth-account-read-routes": { phase: "15", engine: "ts" },
  "server/management/orca-routes": { phase: "13", engine: "ts" },
  "server/management/protocol-routes": { phase: "13", engine: "ts" },
  "server/management/provider-auxiliary-routes": { phase: "15", engine: "ts" },
  "server/management/provider-context-routes": { phase: "13", engine: "ts" },
  "server/management/provider-key-pacing-routes": { phase: "15", engine: "ts" },
  "server/management/provider-key-routes": { phase: "13", engine: "ts" },
  "server/management/provider-preset-routes": { phase: "13", engine: "ts" },
  "server/management/provider-read-routes": { phase: "13", engine: "ts" },
  "server/management/provider-reload-routes": { phase: "13", engine: "ts" },
  "server/management/provider-write-routes": { phase: "13", engine: "ts" },
  "server/management/quota-pool-routes": { phase: "15", engine: "ts" },
  "server/management/quota-reset-routes": { phase: "15", engine: "ts" },
  "server/management/remote-workspace-routes": { phase: "blocked", engine: "blocked", blockerId: "remote-workspace" },
  "server/management/request-history-routes": { phase: "13", engine: "ts" },
  "server/management/route-to-routes": { phase: "16", engine: "ts" },
  "server/management/routing-analytics-routes": { phase: "13", engine: "ts" },
  "server/management/routing-profile-routes": { phase: "13", engine: "ts" },
  "server/management/runtime-routes": { phase: "13", engine: "ts" },
  "server/management/session-inspector-routes": { phase: "16", engine: "ts" },
  "server/management/session-routes": { phase: "13", engine: "ts" },
  "server/management/sidebar-routes": { phase: "13", engine: "ts" },
  "server/management/sidecar-settings-routes": { phase: "13", engine: "ts" },
  "server/management/storage-log-guard-routes": { phase: "13", engine: "ts" },
  "server/management/subagent-model-routes": { phase: "13", engine: "ts" },
  "server/management/system-routes": { phase: "13", engine: "ts" },
  "server/management/telemetry-routes": { phase: "16", engine: "ts" },
  "server/management/unified-quota-routes": { phase: "15", engine: "ts" },
  "server/management/usage-timeline-routes": { phase: "13", engine: "ts" },
  "server/management/vibe-acp-routes": { phase: "15", engine: "ts" },
  "server/management/workflow-budget-routes": { phase: "13", engine: "ts" },
};

const ROUTE_CLASSIFICATION_OVERRIDES: Readonly<Record<string, RouteClassification>> = {
  "GET /api/codex-auth/accounts/use-remaining": { phase: "13", engine: "ts" },
  "PUT /api/codex-auth/accounts/use-remaining": { phase: "13", engine: "ts" },
  "GET /api/codex-auth/active": { phase: "13", engine: "ts" },
  "PUT /api/codex-auth/accounts/alias": { phase: "13", engine: "ts" },
  "PUT /api/codex-auth/accounts/pause": { phase: "13", engine: "ts" },
  "PUT /api/codex-auth/accounts/pause-exhausted": { phase: "13", engine: "ts" },
  "PUT /api/codex-auth/accounts/priority": { phase: "13", engine: "ts" },
  "PUT /api/codex-auth/auto-switch": { phase: "13", engine: "ts" },
  "GET /api/advisor/activity": { phase: "16", engine: "ts" },
  "POST /api/advisor/consult": { phase: "16", engine: "ts" },
  "POST /api/injection-model/suggest": { phase: "15", engine: "ts" },
  "GET /api/subagent-model-fallback": { phase: "15", engine: "ts" },
  "GET /api/subagent-models": { phase: "15", engine: "ts" },
  "POST /api/codex-agent-roles/auto-assign": { phase: "15", engine: "ts" },
  "POST /api/sync": { phase: "16", engine: "ts" },
  "GET /api/update/check": { phase: "15", engine: "ts" },
  "GET /api/update/status": { phase: "15", engine: "ts" },
  "GET /api/claude/inbound-debug": { phase: "14", engine: "ts" },
  "GET /api/debug/injection-logs": { phase: "14", engine: "ts" },
  "GET /api/debug/usage-logs": { phase: "14", engine: "ts" },
  "GET /api/models": { phase: "15", engine: "ts" },
  "POST /api/pricing/refresh": { phase: "15", engine: "ts" },
  "PUT /api/model-discovery": { phase: "15", engine: "ts" },
  "POST /api/model-discovery/refresh": { phase: "15", engine: "ts" },
  "GET /api/model-presets": { phase: "15", engine: "ts" },
  "PUT /api/model-presets": { phase: "15", engine: "ts" },
  "GET /api/selected-models": { phase: "15", engine: "ts" },
  "GET /api/key-providers": { phase: "13", engine: "ts" },
  "GET /api/providers/keychain": { phase: "15", engine: "ts" },
  "POST /api/providers/keychain": { phase: "15", engine: "ts" },
  "GET /api/provider-quotas": { phase: "15", engine: "ts" },
  "GET /api/github/star": { phase: "15", engine: "ts" },
  "POST /api/github/star": { phase: "15", engine: "ts" },
  "GET /api/workflow-budget": { phase: "15", engine: "ts" },
  "POST /api/workflow-budget/clear": { phase: "15", engine: "ts" },
};

const MODULE_AUTH_RULES: Readonly<Record<string, ManagementRouteAuth>> = {
  "server/management/agy-account-routes": "management-local-operator",
  "server/management/claude-cli-account-routes": "management-local-operator",
  "server/management/codex-app-server-routes": "management-local-operator",
  "server/management/grok-acp-routes": "management-local-operator",
  "server/management/vibe-acp-routes": "management-local-operator",
  "server/management/combo-suggestion-routes": "human-gui-session",
  "server/management/orca-routes": "human-gui-session-local-loopback",
  "server/management/link-routes": "link-dashboard-or-admin",
  "server/management/link-operation": "link-dashboard-or-admin",
  "server/management/link-child-ops-routes": "link-dashboard-or-admin",
};

const ROUTE_AUTH_OVERRIDES: Readonly<Record<string, ManagementRouteAuth>> = {
  "POST /api/session/remember": "admin-token-only",
  "POST /api/session/logout": "gui-session-only",
  "POST /api/github/star": "human-gui-session",
  "POST /api/update/desktop-snapshot": "admin-token-or-desktop-snapshot-no-origin",
  "POST /api/keys/reveal": "data-key-reveal-session",
  "GET /api/usage": "management-or-local-read-dashboard-unconfigured",
  "POST /api/oauth/login": "management-or-human-gui-session-for-meta-muse",
  "POST /api/oauth/login/code": "management-or-human-gui-session-for-meta-muse",
  "POST /api/providers/reload": "local-provider-reload-capability",
  "POST /api/system/restart": "management-or-system-restart",
  "POST /api/client-integrations/aside/sync": "management-or-aside-sync",
  "GET /api/models": "management-or-opencode-catalog",
  "GET /api/accounts/events": "management-or-gui-session-revalidated",
  "POST /api/codex-prompt/adopt": "human-gui-session",
  "POST /api/codex-prompt/repair": "human-gui-session",
  "PUT /api/codex-prompt/base": "human-gui-session",
  "PUT /api/codex-prompt/base/select": "human-gui-session",
  "POST /api/codex-prompt/base/import": "human-gui-session",
  "PUT /api/codex-prompt/custom": "human-gui-session",
  "PUT /api/codex-prompt/toggle": "human-gui-session",
  "POST /api/codex-auth/reset-credits/consume": "human-gui-session",
  "POST /api/codex-auth/reset-credits/consume-confirmed": "human-gui-session",
  "POST /api/codex-auth/reset-credits/consume-selected": "human-gui-session",
  "POST /api/grok/reset-coupons/consume": "human-gui-session",
  "POST /api/anthropic/reset-grants/consume": "human-gui-session",
  "PUT /api/telemetry": "human-gui-session",
  "POST /api/telemetry/profile": "human-gui-session",
  "POST /api/codex/cli-update/apply": "paired-gui-session-trusted-loopback",
  "POST /api/codex/desktop-compatibility/authorization": "desktop-browser-session-grant",
  "POST /api/codex/desktop-compatibility/certificate": "desktop-authorized-session",
  "POST /api/codex/desktop-compatibility/runtime": "desktop-authorized-session",
  "POST /api/codex/desktop-compatibility/settings": "desktop-authorized-session",
  "POST /api/remote-workspace/pairing": "paired-gui-session",
  "POST /api/remote-workspace/sessions": "paired-gui-session",
  "POST /api/remote-workspace/sessions/{id}/prompt": "paired-gui-session",
  "DELETE /api/remote-workspace/devices/{id}": "paired-gui-session",
  "DELETE /api/remote-workspace/sessions/{id}": "paired-gui-session",
  "POST /api/claude-intercept/start": "management-trusted-loopback",
  "GET /api/usage/devices": "link-dashboard-session",
  "GET /api/usage/source-facets": "link-dashboard-session",
  "POST /api/link/join": "link-paired-session",
  "GET /api/link/candidates": "link-dashboard-session",
  "POST /api/link/issue": "link-admin-loopback",
  "POST /api/link/ephemeral": "link-admin-loopback",
  "POST /api/link/ephemeral/renew": "link-admin-loopback",
};

export const NON_REGISTRY_MANAGEMENT_PATHS: readonly NonRegistryRouteEntry[] = [
  { method: "GET", path: "/healthz", module: "server/index/serve-options", mutates: false, phase: "13", auth: "unauthenticated-optional-local-attestation", engine: "ts" },
  { method: "GET", path: "/readyz", module: "server/index/serve-options", mutates: false, phase: "13", auth: "unauthenticated-public-or-link-key", engine: "ts" },
  { method: "GET", path: "/opencodex-session", module: "server/index/serve-options", mutates: false, phase: "13", auth: "gui-session-bootstrap", engine: "ts" },
  { method: "POST", path: "/opencodex-session", module: "server/index/serve-options", mutates: true, phase: "13", auth: "gui-pairing-grant-exchange", engine: "ts" },
  { method: "POST", path: "/api/gui/pairing-grants", module: "server/index/serve-options", mutates: true, phase: "13", auth: "gui-pair-capability", engine: "ts" },
  { method: "POST", path: "/api/gui/desktop-pairing-grants", module: "server/index/serve-options", mutates: true, phase: "13", auth: "gui-pair-capability-loopback", engine: "ts" },
  { method: "GET", path: "/", module: "server/gui-static", mutates: false, phase: "13", auth: "unauthenticated-gui-static", engine: "ts" },
  { method: "GET", path: "/recovery", module: "server/recovery-page", mutates: false, phase: "13", auth: "unauthenticated-gui-static", engine: "ts" },
  { method: "POST", path: "/recovery/unlock", module: "server/recovery-page", mutates: true, phase: "13", auth: "human-gui-session-local-loopback", engine: "ts" },
  { method: "POST", path: "/recovery/preview", module: "server/recovery-page", mutates: false, phase: "13", auth: "human-gui-session-local-loopback", engine: "ts" },
  { method: "POST", path: "/recovery/action", module: "server/recovery-page", mutates: true, phase: "13", auth: "human-gui-session-local-loopback", engine: "ts" },
  { method: "GET", path: "/api/version", module: "server/index/ollama-routes", mutates: false, phase: "14", auth: "data-plane-api-auth", engine: "ts" },
  { method: "GET", path: "/api/tags", module: "server/index/ollama-routes", mutates: false, phase: "14", auth: "data-plane-api-auth", engine: "ts" },
  { method: "POST", path: "/api/show", module: "server/index/ollama-routes", mutates: false, phase: "14", auth: "data-plane-api-auth", engine: "ts" },
  { method: "POST", path: "/api/chat", module: "server/index/ollama-routes", mutates: true, phase: "14", auth: "data-plane-api-auth", engine: "ts" },
  { method: "POST", path: "/api/generate", module: "server/index/ollama-routes", mutates: true, phase: "14", auth: "data-plane-api-auth", engine: "ts" },
  { method: "POST", path: "/api/hub-relay/credential", module: "server/index/serve-options", mutates: true, phase: "16", auth: "hub-relay-credential-issue", engine: "ts" },
  { method: "DELETE", path: "/api/hub-relay/credential", module: "server/index/serve-options", mutates: true, phase: "16", auth: "hub-relay-credential-revoke", engine: "ts" },
  { method: "GET", path: "/api/hub-relay/read/{path}", module: "server/index/serve-options", mutates: false, phase: "16", auth: "hub-relay-read-or-management", engine: "ts" },
  { method: "HEAD", path: "/api/hub-relay/read/{path}", module: "server/index/serve-options", mutates: false, phase: "16", auth: "hub-relay-read-or-management", engine: "ts" },
  { method: "POST", path: "/remote-workspace/pair", module: "server/index/serve-options", mutates: true, phase: "blocked", auth: "remote-workspace-pairing-code-no-origin", engine: "blocked", blockerId: "remote-workspace" },
  { method: "GET", path: "/remote-workspace/agent", module: "server/index/serve-options", mutates: false, phase: "blocked", auth: "remote-workspace-device-token-no-origin", engine: "blocked", blockerId: "remote-workspace" },
  { method: "GET", path: "/.well-known/opencodex/link-relay-auth", module: "server/index/link-listener", mutates: false, phase: "16", auth: "link-relay-mutual-hmac", engine: "ts" },
  { method: "POST", path: "/v1/link-management/child-parity", module: "server/index/link-management", mutates: true, phase: "16", auth: "link-key-matching-link-id", engine: "ts" },
  { method: "GET", path: "/v1/link-management/codex-settings", module: "server/index/link-management", mutates: false, phase: "16", auth: "link-key", engine: "ts" },
  { method: "GET", path: "/v1/link-management/route-intent", module: "server/index/link-management", mutates: false, phase: "16", auth: "link-key-owning-link", engine: "ts" },
  { method: "GET", path: "/v1/link-management/route-catalog", module: "server/index/link-management", mutates: false, phase: "16", auth: "link-key-owning-link", engine: "ts" },
  { method: "GET", path: "/v1/link-management/codex-routing", module: "server/index/link-management", mutates: false, phase: "16", auth: "link-key-owning-link", engine: "ts" },
  { method: "GET", path: "/v1/link-management/api/{path}", module: "server/index/link-management", mutates: false, phase: "16", auth: "link-key-passive-read-allowlist", engine: "ts" },
  { method: "HEAD", path: "/v1/link-management/api/{path}", module: "server/index/link-management", mutates: false, phase: "16", auth: "link-key-passive-read-allowlist", engine: "ts" },
  { method: "GET", path: "/api/machine/status", module: "client/machine-listener", mutates: false, phase: "16", auth: "client-machine-gui-session", engine: "ts" },
  { method: "HEAD", path: "/api/machine/status", module: "client/machine-listener", mutates: false, phase: "16", auth: "client-machine-gui-session", engine: "ts" },
  { method: "GET", path: "/api/machine/clients", module: "client/machine-listener", mutates: false, phase: "16", auth: "client-machine-gui-session", engine: "ts" },
  { method: "HEAD", path: "/api/machine/clients", module: "client/machine-listener", mutates: false, phase: "16", auth: "client-machine-gui-session", engine: "ts" },
  { method: "GET", path: "/api/machine/shim", module: "client/machine-listener", mutates: false, phase: "16", auth: "client-machine-gui-session", engine: "ts" },
  { method: "HEAD", path: "/api/machine/shim", module: "client/machine-listener", mutates: false, phase: "16", auth: "client-machine-gui-session", engine: "ts" },
  { method: "POST", path: "/api/machine/sync", module: "client/machine-listener", mutates: true, phase: "16", auth: "client-machine-gui-session-then-403", engine: "ts" },
  { method: "POST", path: "/api/machine/shim", module: "client/machine-listener", mutates: true, phase: "16", auth: "client-machine-gui-session-then-403", engine: "ts" },
  { method: "POST", path: "/api/machine/disconnect", module: "client/machine-listener", mutates: true, phase: "16", auth: "client-machine-gui-session-then-403", engine: "ts" },
  { method: "GET", path: "/api/machine/hub-relay/{path}", module: "client/machine-listener", mutates: false, phase: "16", auth: "client-machine-hub-relay", engine: "ts" },
  { method: "HEAD", path: "/api/machine/hub-relay/{path}", module: "client/machine-listener", mutates: false, phase: "16", auth: "client-machine-hub-relay", engine: "ts" },
  { method: "POST", path: "/api/machine/hub-relay/{path}", module: "client/machine-listener", mutates: true, phase: "16", auth: "client-machine-hub-relay", engine: "ts" },
];

function resolveRouteAuth(route: ManagementRoute): ManagementRouteAuth {
  const key = routeKey(route.method, route.path);
  const direct = ROUTE_AUTH_OVERRIDES[key];
  if (direct) return direct;
  if (route.method === "GET" && LOCAL_READ_PATH_SET.has(route.path)) {
    return "management-or-local-read";
  }
  if (route.method === "PUT" && ACCOUNT_SWITCH_PATH_SET.has(route.path)) {
    return "management-or-account-switch";
  }
  return MODULE_AUTH_RULES[route.module] ?? "management";
}

function resolveRouteClassification(route: ManagementRoute): RouteClassification {
  const key = routeKey(route.method, route.path);
  const override = ROUTE_CLASSIFICATION_OVERRIDES[key];
  if (override) return override;
  const moduleRule = MODULE_CLASSIFICATIONS[route.module];
  if (moduleRule) return moduleRule;
  throw new Error(`unclassified management route: ${key} (module: ${route.module})`);
}

export function assertNoStaleClassificationOverrides(routes: readonly ManagementRoute[]): void {
  const liveKeys = new Set(routes.map(route => routeKey(route.method, route.path)));
  const liveModules = new Set(routes.map(route => route.module));
  for (const key of Object.keys(ROUTE_CLASSIFICATION_OVERRIDES)) {
    if (!liveKeys.has(key)) throw new Error(`stale classification override: ${key}`);
  }
  for (const key of Object.keys(ROUTE_AUTH_OVERRIDES)) {
    if (!liveKeys.has(key)) throw new Error(`stale auth override: ${key}`);
  }
  for (const mod of Object.keys(MODULE_CLASSIFICATIONS)) {
    if (!liveModules.has(mod)) throw new Error(`stale module classification: ${mod}`);
  }
  for (const mod of Object.keys(MODULE_AUTH_RULES)) {
    if (!liveModules.has(mod)) throw new Error(`stale module auth rule: ${mod}`);
  }
}

export function buildManagementRouteLedger(routes: readonly ManagementRoute[]): ManagementRouteLedger {
  assertNoStaleClassificationOverrides(routes);
  const entries: ManagementRouteLedgerEntry[] = routes.map(route => {
    const classification = resolveRouteClassification(route);
    const auth = resolveRouteAuth(route);
    return {
      method: route.method,
      path: route.path,
      module: route.module,
      mutates: route.mutates,
      ...(route.mechanism !== undefined ? { mechanism: route.mechanism } : {}),
      ...(route.exempt !== undefined ? { exempt: route.exempt } : {}),
      phase: classification.phase,
      auth,
      engine: classification.engine,
      ...(classification.blockerId !== undefined ? { blockerId: classification.blockerId } : {}),
      ...(classification.pending !== undefined ? { pending: classification.pending } : {}),
    };
  });
  return {
    schemaVersion: 1,
    routes: entries,
    nonRegistryPaths: NON_REGISTRY_MANAGEMENT_PATHS,
  };
}
