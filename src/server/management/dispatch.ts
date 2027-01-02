import { handleConfigRoutes } from "./config-routes";
import { handleNativeReasoningRetentionRoutes } from "./native-reasoning-retention-routes";
import { handleLogsUsageRoutes } from "./logs-usage-routes";
import { handleStorageLogGuardRoutes } from "./storage-log-guard-routes";
import { handleRequestHistoryRoutes } from "./request-history-routes";
import { handleRoutingAnalyticsRoutes } from "./routing-analytics-routes";
import { handleMetricsRoutes } from "./metrics-routes";
import { handleProviderRoutes } from "./provider-routes";
import { handleProviderPersistentRoutes } from "./provider-persistent-routes";
import { handleModelRoutes } from "./model-routes";
import { handleClaudeInterceptRoutes } from "./claude-intercept-routes";
import { handleAgentSettingsRoutes } from "./agent-settings-routes";
import { handleOauthAccountRoutes } from "./oauth-account-routes";
import { handleComboRoutes } from "./combo-routes";
import { handleDecisionRoutes } from "./decision-routes";
import { handleSystemRoutes } from "./system-routes";
import { handleSidebarRoutes } from "./sidebar-routes";
import { handleUsageTimelineRoutes } from "./usage-timeline-routes";
import { handleCompanionRoutes } from "./companion-routes";
import { handleCodexPromptRoutes } from "./codex-prompt-routes";
import { handleIntegrationRoutes } from "./integration-routes";
import { handleNativeIntegrationRoutes } from "./native-integration-routes";
import { handleClaudeDesktopPickerRoutes } from "./claude-desktop-picker-routes";
import { handleDesktopCompatibilityRoutes } from "./desktop-compatibility-routes";
import { handleDesktopCompatibilityRuntimeRoutes } from "./desktop-compatibility-runtime-routes";
import { handleDesktopCompatibilitySettingsRoutes } from "./desktop-compatibility-settings-routes";
import { handleCodexCliUpdateRoutes } from "./codex-cli-update-routes";
import { handleCursorIntegrationRoutes } from "./cursor-integration-routes";
import type { ManagementContext } from "./context";
import { handleSessionRoutes } from "./session-routes";
import { remoteWorkspaceEnabled } from "../../remote-control/workspace-activation";

/**
 * Namespace match for management route prefixes: exact hit or a child path, never a
 * prefix collision (`/api/labfoo` must not match `/api/lab`).
 */
function pathInManagementNamespace(pathname: string, prefix: string, includeChildren = true): boolean {
  return pathname === prefix || (includeChildren && pathname.startsWith(`${prefix}/`));
}

// Routing-profile and Compatibility Lab handlers statically import the Lab module graph, so mounting
// them eagerly would pull ~70 `src/lab/` modules into every management request -- including installs
// that never opted into Lab.
async function handleRoutingProfileRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/routing-profiles")) return null;
  const { handleRoutingProfileRoutes } = await import("./routing-profile-routes");
  return handleRoutingProfileRoutes(ctx);
}

async function handleLabRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/lab")) return null;
  // Automation is checked first so its narrower namespace keeps its own handler, matching
  // the eager chain's ordering.
  if (pathInManagementNamespace(ctx.url.pathname, "/api/lab/automation")) {
    const { handleLabAutomationRoutes } = await import("./lab-automation-routes");
    return handleLabAutomationRoutes(ctx);
  }
  const { handleLabRoutes } = await import("./lab-routes");
  return handleLabRoutes(ctx);
}

async function handleQuotaResetRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/quota-resets", false)) return null;
  const { handleQuotaResetRoutes } = await import("./quota-reset-routes");
  return handleQuotaResetRoutes(ctx);
}

async function handleLowQuotaRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/codex-auth/low-quota-events", false)) return null;
  const { handleLowQuotaRoutes } = await import("./low-quota-routes");
  return handleLowQuotaRoutes(ctx);
}

/** Lazy for the same reason: the quota-pool assembler pulls every quota cache reader. */
async function handleQuotaPoolRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/quota-pool", false)) return null;
  const { handleQuotaPoolRoutes } = await import("./quota-pool-routes");
  return handleQuotaPoolRoutes(ctx);
}

/** Lazy for the same reason: unified quota projection aggregates all quota caches on demand. */
async function handleUnifiedQuotaRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/unified-quotas", false)) return null;
  const { handleUnifiedQuotaRoutes } = await import("./unified-quota-routes");
  return handleUnifiedQuotaRoutes(ctx);
}

/** Lazy: the OCX-11 fallback state view and its write live off the dashboard's common path. */
async function handleFallbackRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/fallback", false)) return null;
  const { handleFallbackRoutes } = await import("./fallback-routes");
  return handleFallbackRoutes(ctx);
}

/** Lazy: per-account OAuth diagnostics read routing state the account list does not need. */
async function handleAccountDiagnosticsRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/oauth/accounts/diagnostics", false)) return null;
  const { handleAccountDiagnosticsRoutes } = await import("./account-diagnostics-routes");
  return handleAccountDiagnosticsRoutes(ctx);
}

async function handleRouteToRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/route-to")) return null;
  const { handleRouteToRoutes } = await import("./route-to-routes");
  return handleRouteToRoutes(ctx);
}

async function handleWorkflowBudgetRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/workflow-budget", true)) return null;
  const { handleWorkflowBudgetRoutes } = await import("./workflow-budget-routes");
  return handleWorkflowBudgetRoutes(ctx);
}

async function handleCodexAgentRoleRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/codex-agent-roles")) return null;
  const { handleCodexAgentRoleRoutes } = await import("./codex-agent-role-routes");
  return handleCodexAgentRoleRoutes(ctx);
}

/**
 * Lazy like the Lab and routing-profile handlers: the protocol planner reaches the router and
 * the ingress eligibility rules, which no other dashboard request needs.
 */
async function handleProtocolRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/protocols")) return null;
  const { handleProtocolRoutes } = await import("./protocol-routes");
  return handleProtocolRoutes(ctx);
}

async function handleGrokCouponRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/grok/reset-coupons", true)) return null;
  const { handleGrokCouponRoutes } = await import("./grok-coupon-routes");
  return handleGrokCouponRoutes(ctx);
}

async function handleAnthropicResetGrantRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/anthropic/reset-grants", true)) return null;
  const { handleAnthropicResetGrantRoutes } = await import("./anthropic-reset-grant-routes");
  return handleAnthropicResetGrantRoutes(ctx);
}

async function handleRemoteWorkspaceRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/remote-workspace")) return null;
  if (!remoteWorkspaceEnabled(ctx.config)) {
    return Response.json({ available: false, reason: "Remote Workspace requires Hub mode and OCX_REMOTE_WORKSPACE_ENABLED=1.", devices: [], runtimes: {}, sessions: [] }, {
      status: ctx.req.method === "GET" ? 200 : 404, headers: { "cache-control": "no-store" },
    });
  }
  if (ctx.req.method !== "GET" && (
    ctx.principal !== "gui-session"
    || ctx.sessionControl?.isPaired(ctx.req, ctx.config) !== true
  )) {
    return Response.json({ error: "A paired dashboard session is required for Remote Workspace changes." }, { status: 403 });
  }
  const { handleRemoteWorkspaceRoutes } = await import("./remote-workspace-routes");
  return handleRemoteWorkspaceRoutes(ctx);
}

async function handleLinkRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/link")) return null;
  const { handleLinkRoutes } = await import("./link-routes");
  return handleLinkRoutes(ctx);
}

async function handleTelemetryRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/telemetry")) return null;
  const { handleTelemetryRoutes } = await import("./telemetry-routes");
  return handleTelemetryRoutes(ctx);
}

/** Lazy: feature kill switches. */
async function handleFeatureSafetyRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/feature-safety")) return null;
  const { handleFeatureSafetyRoutes } = await import("./feature-safety-routes");
  return handleFeatureSafetyRoutes(ctx);
}

/** Lazy: Antigravity CLI named-account listing, selection, login launch and removal. */
async function handleAgyAccountRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/antigravity-acp/accounts", false)) return null;
  const { handleAgyAccountRoutes } = await import("./agy-account-routes");
  return handleAgyAccountRoutes(ctx);
}

/** Lazy: standalone Codex (App Server) isolated profiles, D8 SIWC guard, and 0-turn quota routes. */
async function handleCodexAppServerRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/codex-app-server")) return null;
  const { handleCodexAppServerRoutes } = await import("./codex-app-server-routes");
  return handleCodexAppServerRoutes(ctx);
}

/** Lazy: Grok Build (ACP) multi-profile management and 0-turn quota routes. */
async function handleGrokAcpRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/grok-acp")) return null;
  const { handleGrokAcpRoutes } = await import("./grok-acp-routes");
  return handleGrokAcpRoutes(ctx);
}

/** Lazy: xAI Grok (Legacy OAuth) RFC 8628 device login and billing-credits quota routes. */
async function handleGrokLegacyOAuthRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/grok-legacy-oauth")) return null;
  const { handleGrokLegacyOAuthRoutes } = await import("./grok-legacy-oauth-routes");
  return handleGrokLegacyOAuthRoutes(ctx);
}

/** Lazy: Claude Code (SDK) multi-account profiles, quota refresh and delegation settings. */
async function handleClaudeCliAccountRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/claude-cli/accounts")) return null;
  const { handleClaudeCliAccountRoutes } = await import("./claude-cli-account-routes");
  return handleClaudeCliAccountRoutes(ctx);
}

/** Lazy: Mistral Vibe (ACP) multi-profile store, D7 delegation toggle, and pool settings. */
async function handleVibeAcpRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/vibe-acp")) return null;
  const { handleVibeAcpRoutes } = await import("./vibe-acp-routes");
  return handleVibeAcpRoutes(ctx);
}

/** Lazy: the Connections projections read Codex and Claude state no other request needs. */
async function handleConnectionStatusRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/connections", false)) return null;
  const { handleConnectionStatusRoutes } = await import("./connection-status-routes");
  return handleConnectionStatusRoutes(ctx);
}

/** Lazy: opt-in Session Inspector routes stay off unrelated management requests. */
async function handleSessionInspectorRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/session-inspector")) return null;
  const { handleSessionInspectorRoutes } = await import("./session-inspector-routes");
  return handleSessionInspectorRoutes(ctx);
}

/** Lazy: SSH reverse-tunnel management for host-less remote Claude 1P targets. */
async function handleClaudeRemoteRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/claude-remote")) return null;
  const { handleClaudeRemoteRoutes } = await import("./claude-remote-routes");
  return handleClaudeRemoteRoutes(ctx);
}

async function handleRuntimeRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/system/runtime", false)) return null;
  const { handleRuntimeRoutes } = await import("./runtime-routes");
  return handleRuntimeRoutes(ctx);
}

export async function dispatchManagementRequest(ctx: ManagementContext) {
  return await handleClaudeInterceptRoutes(ctx)
    ?? (await handleClaudeRemoteRoutesOnDemand(ctx))
    ?? handleSessionRoutes(ctx)
    ?? (await handleLinkRoutesOnDemand(ctx))
    ?? (await handleRemoteWorkspaceRoutesOnDemand(ctx))
    ?? (await handleConfigRoutes(ctx))
    ?? (await handleNativeReasoningRetentionRoutes(ctx))
    ?? (await handleStorageLogGuardRoutes(ctx))
    ?? (await handleLogsUsageRoutes(ctx))
    ?? (await handleSessionInspectorRoutesOnDemand(ctx))
    ?? (await handleRequestHistoryRoutes(ctx))
    ?? (await handleQuotaResetRoutesOnDemand(ctx))
    ?? (await handleLowQuotaRoutesOnDemand(ctx))
    ?? (await handleQuotaPoolRoutesOnDemand(ctx))
    ?? (await handleUnifiedQuotaRoutesOnDemand(ctx))
    ?? (await handleFallbackRoutesOnDemand(ctx))
    ?? (await handleAccountDiagnosticsRoutesOnDemand(ctx))
    ?? (await handleRouteToRoutesOnDemand(ctx))
    ?? (await handleWorkflowBudgetRoutesOnDemand(ctx))
    ?? (await handleCodexAgentRoleRoutesOnDemand(ctx))
    ?? (await handleProtocolRoutesOnDemand(ctx))
    ?? (await handleGrokCouponRoutesOnDemand(ctx))
    ?? (await handleAnthropicResetGrantRoutesOnDemand(ctx))
    ?? handleMetricsRoutes(ctx)
    ?? (await handleRoutingAnalyticsRoutes(ctx))
    ?? (await handleRoutingProfileRoutesOnDemand(ctx))
    ?? (await handleAgyAccountRoutesOnDemand(ctx))
    ?? (await handleCodexAppServerRoutesOnDemand(ctx))
    ?? (await handleGrokAcpRoutesOnDemand(ctx))
    ?? (await handleGrokLegacyOAuthRoutesOnDemand(ctx))
    ?? (await handleClaudeCliAccountRoutesOnDemand(ctx))
    ?? (await handleVibeAcpRoutesOnDemand(ctx))
    ?? dispatchProviderAndSystemRoutes(ctx);
}

async function dispatchProviderAndSystemRoutes(ctx: ManagementContext) {
  return await handleProviderRoutes(ctx)
    ?? (await handleProviderPersistentRoutes(ctx))
    ?? (await handleModelRoutes(ctx))
    ?? (await handleIntegrationRoutes(ctx))
    ?? (await handleNativeIntegrationRoutes(ctx))
    ?? (await handleConnectionStatusRoutesOnDemand(ctx))
    ?? (await handleCursorIntegrationRoutes(ctx))
    ?? (await handleClaudeDesktopPickerRoutes(ctx))
    ?? (await handleDesktopCompatibilityRoutes(ctx))
    ?? (await handleDesktopCompatibilityRuntimeRoutes(ctx))
    ?? (await handleDesktopCompatibilitySettingsRoutes(ctx))
    ?? (await handleCodexCliUpdateRoutes(ctx))
    ?? (await handleAgentSettingsRoutes(ctx))
    ?? (await handleCodexPromptRoutes(ctx))
    ?? (await handleOauthAccountRoutes(ctx))
    ?? (await handleDecisionRoutes(ctx))
    ?? (await handleComboRoutes(ctx))
    ?? (await handleRuntimeRoutesOnDemand(ctx))
    ?? (await handleSystemRoutes(ctx))
    ?? (await handleLabRoutesOnDemand(ctx))
    ?? (await handleTelemetryRoutesOnDemand(ctx))
    ?? (await handleFeatureSafetyRoutesOnDemand(ctx))
    ?? (await handleUsageTimelineRoutes(ctx))
    ?? (await handleCompanionRoutes(ctx))
    ?? (await handleSidebarRoutes(ctx));
}
