import { assertConfigWriteAllowed, withConfigRefusalBoundary } from "./management/config-refusal-boundary";
import { remoteWorkspaceEnabled } from "../remote-control/workspace-activation";
import { randomUUID } from "node:crypto";
import type { CatalogModel } from "../codex/catalog";
import { catalogModelSlug, invalidateCodexModelsCache, nativeContextLimits, nativeModelRows, uniqueCatalogModelsForPublicList } from "../codex/catalog";
import {
  DEFAULT_SUBAGENT_MODELS,
  codexAutoStartEnabled,
  hasOwnProvider,
  isValidProviderName,
  multiAgentGuidanceEnabled,
  providerBaseUrlConfigError,
  providerHeadersConfigError,
  saveConfigPreservingClaudeCode,
} from "../config";
import {
  clearLoginState,
  getLoginStatus,
  isPublicOAuthProvider,
  listOAuthProviders,
  startLoginFlow,
  submitManualLoginCode,
  upsertOAuthProvider,
} from "../oauth";
import { OAuthMutationBusyError, removeCredential } from "../oauth/store";
import { providerDestinationResolvedError } from "../lib/destination-policy";
import { enrichProviderFromCatalog, listKeyLoginProviders } from "../oauth/key-providers";
import { deriveProviderPresets } from "../providers/derive";
import { providerCodexAccountMode } from "../providers/registry";
import { routedSlug, slugEquals } from "../providers/slug-codec";
import { clearProviderQuotaCache, fetchProviderQuotaReports } from "../providers/quota";
import { isCanonicalOpenAiForwardProvider, OPENAI_CODEX_PROVIDER_ID } from "../providers/openai-tiers";
import { clearThreadAccountMap } from "../codex/routing";
import { primeCodexPoolQuotas } from "../codex/auth-api";
import { DEFAULT_PROVIDER_CONTEXT_CAP, globalContextCapValue, providerContextCap, providerContextCaps, setAllProviderContextCaps, setGlobalContextCapValue, setProviderContextCap } from "../providers/context-cap";
import { resolveCodexHomeDir } from "../codex/home";
import { readUsageEntries } from "../usage/log";
import { getUsageDebugLogEntries } from "../usage/debug";
import { parseRange, parseUsageSurface, summarizeUsage } from "../usage/summary";
import { stripCodexRuntimeProviderFields } from "../codex/auth-context";
import { getProviderRegistryEntry } from "../providers/registry";
import { getDebugLogEntries } from "../lib/debug-log-buffer";
import { getInjectionDebugLogEntries } from "../lib/injection-debug-log";
import {
  clearDebugSettings,
  clearDebugSetting,
  getDebugSettings,
  setDebugSettings,
  type DebugFlag,
} from "../lib/debug-settings";
import type { OcxClaudeCodeConfig, OcxClaudeDesktopProfile, OcxConfig, OcxCustomModel, OcxProviderConfig } from "../types";
import type { DesktopProfileModel } from "../claude/desktop-profile";
import { drainAndShutdown } from "./lifecycle";
import { acquireExplicitShutdownIntent, noteExplicitShutdownRequested } from "./management/system-restart";
import { filterRequestLogs, getRequestLogEntries, type RequestLogEntry } from "./request-log";
import { estimateComboCost, estimateRequestCost, normalizeCostTokens, tokensPerSecond } from "../usage/cost";
import type { PersistedUsageAttempt } from "../usage/log";
import { inheritTrustedHubManagementRequest, isAllowedManagementOrigin, jsonResponse, providerManagementConfigError, publicProviderBaseUrl, safeConfigDTO } from "./auth-cors";
import { applySystemEnvToggle } from "./system-env";

import type { ManagementApiDeps } from "./management/context";
import type { ManagementContext } from "./management/context";
import type { ManagementPrincipal, ManagementSessionControl } from "./management-auth";
import type { ManagementRequestIngress } from "./management/context";
export type { ManagementApiDeps } from "./management/context";
import { fetchAllModels } from "./management/shared";
import { CatalogGatherBusyError } from "../codex/catalog/provider-fetch";
import type { CatalogDisposition, ConvergeCodex } from "../codex/convergence-types";
import { normalizeCatalogDisposition } from "../codex/catalog-refresh-status";
import { managementBodyTooLargeResponse } from "./management/body";
import { handleSessionRoutes, SESSION_REMEMBER_PATH } from "./management/session-routes";
import { siblingRefusesManagementRequest } from "./management/sibling-guard";
import { siblingOfLivePort, siblingSkipMessage } from "../codex/sibling-start";
import { packageVersion } from "../lib/package-version";
import { isLocalAccountSwitchPath } from "../lib/local-account-switch-capability";
import { readVerifiedAccountSwitchBody } from "./local-account-switch-auth";
import { ConfigWritePublishedError } from "../config/persist-unlocked";
import { notifyLiveConfigObservers } from "../lib/state-store-registrations";
import { adoptPublishedWrite } from "../config/live-reconcile";

// installed npm version instead of a stale hardcode.
const MANAGEMENT_VERSION_FALLBACK = "0.0.0";
export const VERSION = packageVersion(MANAGEMENT_VERSION_FALLBACK);

const CONFIG_BOOKKEEPING_WARNING = "config_bookkeeping_failed" as const;

function publishedConfigWriteResponse(req: Request, config: OcxConfig, error: ConfigWritePublishedError): Response {
  // The response remains explicitly published and unverified, also when nothing can be adopted.
  adoptPublishedWrite(config, error);
  notifyLiveConfigObservers(config);
  return jsonResponse({
    ok: false,
    success: false,
    published: true,
    error: "Configuration was published, but post-publication bookkeeping failed",
    warning: CONFIG_BOOKKEEPING_WARNING,
    bookkeepingError: { code: CONFIG_BOOKKEEPING_WARNING },
  }, 500, req, config);
}

const managementConvergenceBindings = new WeakMap<object, Readonly<{
  factory: (config: Readonly<OcxConfig>) => ConvergeCodex;
  converge: ConvergeCodex;
}>>();

/**
 * Namespace match for management route prefixes: exact hit or a child path, never a
 * prefix collision (`/api/labfoo` must not match `/api/lab`).
 */
function pathInManagementNamespace(pathname: string, prefix: string, includeChildren = true): boolean {
  return pathname === prefix || (includeChildren && pathname.startsWith(`${prefix}/`));
}

/**
 * Routing-profile and Compatibility Lab handlers statically import the Lab module graph,
 * so mounting them eagerly would pull ~70 `src/lab/` modules into every management
 * request -- including installs that never opted into Lab. Loading them per namespace
 * keeps `management-api.ts` on the same footing as the three protected core files.
 *
 * Cherry-picked from @Wibias's PR #1676, which solved this before the boundary work
 * reached it. See devlog/_fin/260814_lab_core_decoupling/.
 */
async function handleRoutingProfileRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/routing-profiles")) return null;
  const { handleRoutingProfileRoutes } = await import("./management/routing-profile-routes");
  return handleRoutingProfileRoutes(ctx);
}

async function handleLabRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/lab")) return null;
  // Automation is checked first so its narrower namespace keeps its own handler, matching
  // the eager chain's ordering.
  if (pathInManagementNamespace(ctx.url.pathname, "/api/lab/automation")) {
    const { handleLabAutomationRoutes } = await import("./management/lab-automation-routes");
    return handleLabAutomationRoutes(ctx);
  }
  const { handleLabRoutes } = await import("./management/lab-routes");
  return handleLabRoutes(ctx);
}

/**
 * Lazy like the Lab and routing-profile handlers, and for the same recorded reason: this file is
 * mounted for every dashboard request, so a static import would put the quota-reset store and
 * its config resolution on all of them.
 */
async function handleQuotaResetRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/quota-resets", false)) return null;
  const { handleQuotaResetRoutes } = await import("./management/quota-reset-routes");
  return handleQuotaResetRoutes(ctx);
}

async function handleLowQuotaRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/codex-auth/low-quota-events", false)) return null;
  const { handleLowQuotaRoutes } = await import("./management/low-quota-routes");
  return handleLowQuotaRoutes(ctx);
}

/** Lazy for the same reason: the quota-pool assembler pulls every quota cache reader. */
async function handleQuotaPoolRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/quota-pool", false)) return null;
  const { handleQuotaPoolRoutes } = await import("./management/quota-pool-routes");
  return handleQuotaPoolRoutes(ctx);
}

/** Lazy for the same reason: unified quota projection aggregates all quota caches on demand. */
async function handleUnifiedQuotaRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/unified-quotas", false)) return null;
  const { handleUnifiedQuotaRoutes } = await import("./management/unified-quota-routes");
  return handleUnifiedQuotaRoutes(ctx);
}

/** Lazy: the OCX-11 fallback state view and its write live off the dashboard's common path. */
async function handleFallbackRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/fallback", false)) return null;
  const { handleFallbackRoutes } = await import("./management/fallback-routes");
  return handleFallbackRoutes(ctx);
}

/** Lazy: per-account OAuth diagnostics read routing state the account list does not need. */
async function handleAccountDiagnosticsRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/oauth/accounts/diagnostics", false)) return null;
  const { handleAccountDiagnosticsRoutes } = await import("./management/account-diagnostics-routes");
  return handleAccountDiagnosticsRoutes(ctx);
}

async function handleRouteToRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/route-to")) return null;
  const { handleRouteToRoutes } = await import("./management/route-to-routes");
  return handleRouteToRoutes(ctx);
}

/**
 * Lazy like the Lab and routing-profile handlers, and for the same recorded reason: this file is
 * mounted for every dashboard request, so a static import would put the workflow-budget ledger
 * on all of them.
 */
async function handleWorkflowBudgetRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/workflow-budget", true)) return null;
  const { handleWorkflowBudgetRoutes } = await import("./management/workflow-budget-routes");
  return handleWorkflowBudgetRoutes(ctx);
}

async function handleCodexAgentRoleRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/codex-agent-roles")) return null;
  const { handleCodexAgentRoleRoutes } = await import("./management/codex-agent-role-routes");
  return handleCodexAgentRoleRoutes(ctx);
}

/**
 * Lazy like the Lab and routing-profile handlers: the protocol planner reaches the router and
 * the ingress eligibility rules, which no other dashboard request needs.
 */
async function handleProtocolRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/protocols")) return null;
  const { handleProtocolRoutes } = await import("./management/protocol-routes");
  return handleProtocolRoutes(ctx);
}

async function handleGrokCouponRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/grok/reset-coupons", true)) return null;
  const { handleGrokCouponRoutes } = await import("./management/grok-coupon-routes");
  return handleGrokCouponRoutes(ctx);
}

async function handleAnthropicResetGrantRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/anthropic/reset-grants", true)) return null;
  const { handleAnthropicResetGrantRoutes } = await import("./management/anthropic-reset-grant-routes");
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
  const { handleRemoteWorkspaceRoutes } = await import("./management/remote-workspace-routes");
  return handleRemoteWorkspaceRoutes(ctx);
}

async function handleLinkRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/link")) return null;
  const { handleLinkRoutes } = await import("./management/link-routes");
  return handleLinkRoutes(ctx);
}

async function handleTelemetryRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/telemetry")) return null;
  const { handleTelemetryRoutes } = await import("./management/telemetry-routes");
  return handleTelemetryRoutes(ctx);
}

/** Lazy: feature kill switches. */
async function handleFeatureSafetyRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/feature-safety")) return null;
  const { handleFeatureSafetyRoutes } = await import("./management/feature-safety-routes");
  return handleFeatureSafetyRoutes(ctx);
}

/** Lazy: Google Colab is optional, so a user without it never runs `src/colab/`. */
async function handleColabRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/colab")) return null;
  if (pathInManagementNamespace(ctx.url.pathname, "/api/colab/clients")) {
    const { handleColabClientRoutes } = await import("./management/colab-client-routes");
    return handleColabClientRoutes(ctx);
  }
  const { handleColabRoutes } = await import("./management/colab-routes");
  return handleColabRoutes(ctx);
}

/** Lazy: Antigravity CLI named-account listing, selection, login launch and removal. */
async function handleAgyAccountRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/antigravity-acp/accounts", false)) return null;
  const { handleAgyAccountRoutes } = await import("./management/agy-account-routes");
  return handleAgyAccountRoutes(ctx);
}

/** Lazy: standalone Codex (App Server) isolated profiles, D8 SIWC guard, and 0-turn quota routes. */
async function handleCodexAppServerRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/codex-app-server")) return null;
  const { handleCodexAppServerRoutes } = await import("./management/codex-app-server-routes");
  return handleCodexAppServerRoutes(ctx);
}

/** Lazy: Grok Build (ACP) multi-profile management and 0-turn quota routes. */
async function handleGrokAcpRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/grok-acp")) return null;
  const { handleGrokAcpRoutes } = await import("./management/grok-acp-routes");
  return handleGrokAcpRoutes(ctx);
}

/** Lazy: xAI Grok (Legacy OAuth) RFC 8628 device login and billing-credits quota routes. */
async function handleGrokLegacyOAuthRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/grok-legacy-oauth")) return null;
  const { handleGrokLegacyOAuthRoutes } = await import("./management/grok-legacy-oauth-routes");
  return handleGrokLegacyOAuthRoutes(ctx);
}

/** Lazy: Claude Code (SDK) multi-account profiles, quota refresh and delegation settings. */
async function handleClaudeCliAccountRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/claude-cli/accounts")) return null;
  const { handleClaudeCliAccountRoutes } = await import("./management/claude-cli-account-routes");
  return handleClaudeCliAccountRoutes(ctx);
}

/** Lazy: Mistral Vibe (ACP) multi-profile store, D7 delegation toggle, and pool settings. */
async function handleVibeAcpRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/vibe-acp")) return null;
  const { handleVibeAcpRoutes } = await import("./management/vibe-acp-routes");
  return handleVibeAcpRoutes(ctx);
}

/** Lazy: the Connections projections read Codex and Claude state no other request needs. */
async function handleConnectionStatusRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/connections", false)) return null;
  const { handleConnectionStatusRoutes } = await import("./management/connection-status-routes");
  return handleConnectionStatusRoutes(ctx);
}

/** Lazy: opt-in Session Inspector routes stay off unrelated management requests. */
async function handleSessionInspectorRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/session-inspector")) return null;
  const { handleSessionInspectorRoutes } = await import("./management/session-inspector-routes");
  return handleSessionInspectorRoutes(ctx);
}

/** Lazy: SSH reverse-tunnel management for host-less remote Claude 1P targets. */
async function handleClaudeRemoteRoutesOnDemand(ctx: ManagementContext): Promise<Response | null> {
  if (!pathInManagementNamespace(ctx.url.pathname, "/api/claude-remote")) return null;
  const { handleClaudeRemoteRoutes } = await import("./management/claude-remote-routes");
  return handleClaudeRemoteRoutes(ctx);
}

/** Source code and file parts for Google Colab. Their handlers stop reading at 4 and 16 MiB. */
const COLAB_CONTENT_PATH = /^\/api\/colab\/(?:run|runtimes\/[a-z0-9-]{1,63}\/files)$/;

export function handleManagementAPI(...args: Parameters<typeof routeManagementRequest>): Promise<Response | null> {
  const [req, , config, , principal] = args;
  return withConfigRefusalBoundary(req, config, principal, async () => {
    try {
      return await routeManagementRequest(...args);
    } catch (error) {
      if (error instanceof ConfigWritePublishedError) return publishedConfigWriteResponse(req, config, error);
      throw error;
    }
  });
}

async function routeManagementRequest(
  req: Request,
  url: URL,
  config: OcxConfig,
  deps: ManagementApiDeps = {},
  principal?: ManagementPrincipal,
  sessionControl?: ManagementSessionControl,
  requestIngress: ManagementRequestIngress = { trustedLoopback: false },
): Promise<Response | null> {
  if (!isAllowedManagementOrigin(req, config)) {
    // A proxied dashboard reaches Remember through this gate first; name the reason (#8338).
    const remember = url.pathname === SESSION_REMEMBER_PATH ? { code: "remember_requires_direct_origin" } : {};
    return jsonResponse({ error: "cross-origin request blocked", ...remember }, 403, req, config);
  }
  if (principal === "local-account-switch-capability") {
    if (req.method !== "PUT" || !isLocalAccountSwitchPath(url.pathname) || url.search !== "") {
      return jsonResponse({ error: "account switch capability scope mismatch" }, 403, req, config);
    }
    if (req.headers.has("content-encoding")) {
      return jsonResponse({ error: "content encoding is not supported" }, 415, req, config);
    }
    const verified = await readVerifiedAccountSwitchBody(req);
    if (verified.status !== 200) {
      return jsonResponse({ error: "account switch body rejected" }, verified.status, req, config);
    }
    const sourceReq = req;
    req = new Request(req.url, { method: req.method, headers: req.headers, body: Buffer.from(verified.body) });
    inheritTrustedHubManagementRequest(sourceReq, req);
  }
  // Management bodies are small JSON (provider names, key ids, settings). Reject oversized
  // payloads before any handler buffers them — the data plane has its own decompression cap.
  if (req.method === "POST" || req.method === "PUT" || req.method === "PATCH") {
    const contentLength = Number(req.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > 2 * 1024 * 1024 && !COLAB_CONTENT_PATH.test(url.pathname)) {
      return jsonResponse({ error: "request body too large" }, 413, req, config);
    }
  }
  async function convergeCodexCatalog(): Promise<CatalogDisposition> {
    let convergenceInvoked = false;
    let managementConvergeCodex: ConvergeCodex | undefined;
    try {
      if (!managementConvergeCodex) {
        const factory = deps.createManagementConvergeCodex
          ?? (await import("../codex/management-convergence")).createManagementConvergeCodex;
        if (typeof factory !== "function") throw new TypeError("Catalog convergence factory is unavailable.");
        let binding = managementConvergenceBindings.get(config);
        if (!binding || binding.factory !== factory) {
          const created = factory(config);
          if (typeof created !== "function") throw new TypeError("Catalog convergence factory returned no function.");
          binding = { factory, converge: created };
          managementConvergenceBindings.set(config, binding);
        }
        managementConvergeCodex = binding.converge;
      }
      const { createCatalogConvergeRequest } = await import("../codex/catalog-admission");
      convergenceInvoked = true;
      const outcome = await managementConvergeCodex(createCatalogConvergeRequest({ deadlineMs: 1_000 }));
      const catalogRefresh = outcome?.kind === "catalog-only"
        ? normalizeCatalogDisposition(outcome.catalogRefresh)
        : null;
      if (!catalogRefresh) {
        throw new TypeError("Catalog convergence returned an invalid outcome.");
      }
      return catalogRefresh;
    } catch (error) {
      // #1784: this used to manufacture `reason: "disk"` for every escaping error, so a
      // programming fault and a full filesystem were indistinguishable and both reported
      // non-retryable. Classify honestly and keep the cause allowlisted.
      const invalidRequest = error instanceof TypeError
        || error instanceof RangeError
        || error instanceof SyntaxError;
      return {
        status: "failed",
        reason: invalidRequest ? "request-invalid" : "internal",
        phase: convergenceInvoked ? "commit" : "gather",
        retryable: false,
        partialWrite: convergenceInvoked,
        cause: { kind: invalidRequest ? "invalid-request" : "unknown" },
      };
    }
  }

  async function syncClaudeAgentDefsBestEffort(): Promise<void> {
    try {
      const { injectClaudeAgentDefs } = await import("../claude/agents-inject");
      if (config.claudeCode?.enabled === false || config.claudeCode?.injectAgents === false) {
        injectClaudeAgentDefs(config, {}, deps.claudeAgentConfigDir);
        return;
      }
      try {
        const [models, { buildClaudeContextWindows }, { visibleNativeSlugs }] = await Promise.all([
          fetchAllModels(config),
          import("../claude/context-windows"),
          import("../codex/catalog"),
        ]);
        injectClaudeAgentDefs(
          config,
          buildClaudeContextWindows([...visibleNativeSlugs(config)], models, nativeContextLimits(config)),
          deps.claudeAgentConfigDir,
        );
      } catch {
        // Keep routes available through a provider-discovery blip. A later
        // launch-time sync restores any context markers missing from this pass.
        injectClaudeAgentDefs(config, {}, deps.claudeAgentConfigDir);
      }
    } catch { /* best-effort */ }
  }
  const ctx: ManagementContext = {
    req, url, config, deps, version: VERSION, principal, sessionControl,
    trustedLoopbackIngress: requestIngress.trustedLoopback,
    guiSessionIssuance: requestIngress.guiSessionIssuance ?? null,
    convergeCodexCatalog, syncClaudeAgentDefsBestEffort,
  };
  // Before any route module, including the link, native-main and codex-auth dispatch below.
  if (siblingRefusesManagementRequest(req.method, url.pathname)) {
    return jsonResponse({ error: siblingSkipMessage(), code: "sibling_instance" }, 409, req, config);
  }
  assertConfigWriteAllowed(req.method, url.pathname, principal);
  let routed: Response | null | undefined;
  try {
    const routes = await import("./management/route-handlers");
    routed = await routes.handleClaudeInterceptRoutes(ctx)
    ??     (await handleClaudeRemoteRoutesOnDemand(ctx))
    ??     handleSessionRoutes(ctx)
    ??     (await handleLinkRoutesOnDemand(ctx))
    ??     (await handleRemoteWorkspaceRoutesOnDemand(ctx))
    ??     (await routes.handleConfigRoutes(ctx))
    ??     (await routes.handleNativeReasoningRetentionRoutes(ctx))
    ??     (await routes.handleStorageLogGuardRoutes(ctx))
    ??     (await routes.handleLogsUsageRoutes(ctx))
    ??     (await handleSessionInspectorRoutesOnDemand(ctx))
    ??     (await routes.handleRequestHistoryRoutes(ctx))
    ??     (await handleQuotaResetRoutesOnDemand(ctx))
    ??     (await handleLowQuotaRoutesOnDemand(ctx))
    ??     (await handleQuotaPoolRoutesOnDemand(ctx))
    ??     (await handleUnifiedQuotaRoutesOnDemand(ctx))
    ??     (await handleFallbackRoutesOnDemand(ctx))
    ??     (await handleAccountDiagnosticsRoutesOnDemand(ctx))
    ??     (await handleRouteToRoutesOnDemand(ctx))
    ??     (await handleWorkflowBudgetRoutesOnDemand(ctx))
    ??     (await handleCodexAgentRoleRoutesOnDemand(ctx))
    ??     (await handleProtocolRoutesOnDemand(ctx))
    ??     (await handleGrokCouponRoutesOnDemand(ctx))
    ??     (await handleAnthropicResetGrantRoutesOnDemand(ctx))
    ??     routes.handleMetricsRoutes(ctx)
    ??     (await routes.handleRoutingAnalyticsRoutes(ctx))
    ??     (await handleRoutingProfileRoutesOnDemand(ctx))
    ??     (await handleAgyAccountRoutesOnDemand(ctx))
    ??     (await handleCodexAppServerRoutesOnDemand(ctx))
    ??     (await handleGrokAcpRoutesOnDemand(ctx))
    ??     (await handleGrokLegacyOAuthRoutesOnDemand(ctx))
    ??     (await handleClaudeCliAccountRoutesOnDemand(ctx))
    ??     (await handleVibeAcpRoutesOnDemand(ctx))
    ??     (await routes.handleProviderRoutes(ctx))
    ??     (await routes.handleModelRoutes(ctx))
    ??     (await routes.handleIntegrationRoutes(ctx))
    ??     (await routes.handleNativeIntegrationRoutes(ctx))
    ??     (await handleConnectionStatusRoutesOnDemand(ctx))
    ??     (await routes.handleCursorIntegrationRoutes(ctx))
    ??     (await routes.handleClaudeDesktopPickerRoutes(ctx))
    ??     (await routes.handleDesktopCompatibilityRoutes(ctx))
    ??     (await routes.handleDesktopCompatibilityRuntimeRoutes(ctx))
    ??     (await routes.handleDesktopCompatibilitySettingsRoutes(ctx))
    ??     (await routes.handleCodexCliUpdateRoutes(ctx))
    ??     (await routes.handleAgentSettingsRoutes(ctx))
    ??     (await routes.handleCodexPromptRoutes(ctx))
    ??     (await routes.handleOauthAccountRoutes(ctx))
    ??     (await routes.handleDecisionRoutes(ctx))
    ??     (await routes.handleComboRoutes(ctx))
    ??     (await routes.handleSystemRoutes(ctx))
    ??     (await handleLabRoutesOnDemand(ctx))
      ?? (await handleTelemetryRoutesOnDemand(ctx))
      ?? (await handleFeatureSafetyRoutesOnDemand(ctx))
      ?? (await handleColabRoutesOnDemand(ctx))
      ?? (await routes.handleUsageTimelineRoutes(ctx))
      ?? (await routes.handleCompanionRoutes(ctx))
      ?? (await routes.handleSidebarRoutes(ctx));
  } catch (error) {
    const tooLarge = managementBodyTooLargeResponse(error, req, config);
    if (tooLarge) return tooLarge;
    if (error instanceof OAuthMutationBusyError) {
      return new Response(JSON.stringify({ error: { type: "server_error", code: "oauth_mutation_busy", message: error.message } }), {
        status: 503,
        headers: { "content-type": "application/json", "Retry-After": "1" },
      });
    }
    if (!(error instanceof CatalogGatherBusyError)) throw error;
    return new Response(JSON.stringify({ error: { type: "server_error", code: "catalog_busy", message: error.message } }), {
      status: 503,
      headers: { "content-type": "application/json", "Retry-After": "1" },
    });
  }
  if (routed) return routed;

  if (url.pathname === "/api/stop" && req.method === "GET") {
    const response = jsonResponse((await import("./stop-teardown")).stopCapabilities(), 200, req, config);
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
  if (url.pathname === "/api/stop" && req.method === "POST") {
    const { installedServiceRespawnRisk, stopServiceIfInstalledDetailed, isServiceOwnershipError } = await import("../service");
    // `ocx stop` performs its own shared teardown AFTER verifying the scheduler did not
    // respawn the proxy (#3008). Without this the child restores native Codex and strips
    // the Grok fence here, so a survivor found moments later has already had the shared
    // config pulled out from under it — and the parent's `ownershipBlocked` guard can
    // only prevent a second, redundant teardown. A direct caller sends nothing and keeps
    // the self-contained behaviour.
    //
    // The query flag alone is not enough to hand over the obligation: any authenticated
    // caller could set it and simply exit, leaving client config pointed at a proxy that
    // no longer exists. Honour the deferral only when the caller left a pending-teardown
    // receipt on disk, which a later stop/update can find and finish.
    // Decide BEFORE touching the manager. Stopping the Task Scheduler task and then
    // refusing left the proxy running with its manager stopped — worse than either
    // outcome. This process cannot verify its own post-exit respawn window; only the
    // receipt-backed parent `ocx stop` can, which is what the deferral exists for.
    const { deferralMatchesReceipt } = await import("../config/pending-teardown");
    const { deferralHonored, desktopSupervisedStopRefusal, performStopTeardown, preflightStopTeardownOwnership } = await import("./stop-teardown");
    // The desktop app would start this proxy again within seconds; refuse before anything is
    // touched and point at its tray, whose Stop it honours (#3008 refuses an undone stop the same way).
    const desktopRefusal = desktopSupervisedStopRefusal(principal);
    if (desktopRefusal) return jsonResponse(desktopRefusal, 409, req, config);
    // Only a receipt for the port this listener is actually bound to defers its teardown (#8416);
    // before it serves there is no such port, and no receipt is honoured.
    const { boundServerPort } = await import("./lifecycle");
    const servedPort = boundServerPort();
    const ownsThisReceipt = (nonce: string | null) => deferralMatchesReceipt(nonce, servedPort);
    const holdsReceipt = deferralHonored(url, ownsThisReceipt);
    // A sibling never runs under a service manager, and the installed service is the live
    // owner's: asking the manager to stop from here would refuse, or boot the owner's job out.
    const sibling = siblingOfLivePort() !== null;
    const respawnRisk = holdsReceipt || sibling ? "none" : installedServiceRespawnRisk();
    if (respawnRisk === "respawnable") {
      return jsonResponse({
        success: false,
        code: "respawnable_service",
        message: "This proxy is managed by a Task Scheduler wrapper that can respawn it, so the stop must be run by `ocx stop`, which verifies the respawn window. Nothing was changed.",
      }, 409, req, config);
    }
    if (respawnRisk === "self-unload") {
      // This proxy IS the launchd/systemd job, so stopping the manager below would
      // terminate the handler before the shared teardown at the end of this route restores
      // the native Codex keys — the dashboard Stop button left `openai_base_url`,
      // `experimental_realtime_ws_base_url` and `model_catalog_json` pointed at a dead
      // proxy (#4023). Refuse before touching anything, like the Windows branch above.
      // `ocx stop` is safe because it runs outside this process and owns the teardown
      // through its receipt, which is why the receipt-backed caller never reaches here.
      return jsonResponse({
        success: false,
        code: "self_unload_service",
        message: "This proxy is running as the installed service, so stopping the manager from inside it would end this process before native Codex is restored. Run `ocx stop`, which stops the service from outside and completes the restore. Nothing was changed.",
      }, 409, req, config);
    }
    if (respawnRisk === "unknown") {
      // Do NOT send them to `ocx stop`: it maps the same unanswerable probe to a stop
      // failure, so that advice would be a loop. The scheduler query itself is what needs
      // fixing (#3008).
      return jsonResponse({
        success: false,
        code: "service_state_unknown",
        message: "The Windows Task Scheduler state could not be read, so this proxy cannot tell whether a wrapper would respawn it. Nothing was changed. Run `ocx service status` to see the query error, repair Task Scheduler access, then retry.",
      }, 409, req, config);
    }
    // Block automatic handoff while deciding, without committing a refused stop.
    const releaseStopIntent = acquireExplicitShutdownIntent();
    try {
      if (!holdsReceipt && !sibling) {
        const refusal = preflightStopTeardownOwnership();
        if (refusal) return jsonResponse(refusal, 409, req, config);
      }
      let serviceStop: import("../service").ServiceStopOutcome;
      try {
        // #7771: on Windows the route skips Part A for a receipt that records it, caps it at
        // 6 s for one that does not, and sweeps a deleted task's stray wrapper in 4 s.
        serviceStop = sibling ? "absent" : await (await import("./stop-service-route")).routeServiceStop(url, holdsReceipt);
      } catch (err) {
        if (isServiceOwnershipError(err)) {
          // The installed service belongs to another CODEX_HOME/OPENCODEX_HOME: it would respawn
          // this proxy immediately, and its shared config is not ours to tear down. Refuse the
          // stop instead of half-performing it. 409, not 500 — the request is well-formed.
          return jsonResponse({ success: false, message: err.message }, 409, req, config);
        }
        throw err;
      }
      // The boolean helper collapses "failed" into the same false as "no service installed",
      // so this route used to tear down shared config and exit while a manager that refused
      // to stop was still there to respawn the proxy (#3008).
      if (serviceStop === "failed") {
        return jsonResponse({
          success: false,
          message: "The installed service manager did not stop; it may respawn the proxy. Shared client config was left alone. Run `ocx stop` from the home that owns the service.",
        }, 409, req, config);
      }
      if (serviceStop === "state-unknown") {
        return jsonResponse({
          success: false,
          code: "service_state_unknown",
          message: "The Windows service or process state could not be verified, so the stop could not be confirmed. Shared client config was left alone.",
        }, 409, req, config);
      }
      // The pre-check above already refused the respawnable case without a receipt, so
      // reaching here with one means the parent owns the verification.
      // Both managed configs come down together on an explicit teardown. The daemon's own
      // syncCleanup skips this when OCX_SERVICE is set (so a crash/respawn keeps the fence),
      // which is exactly why an intentional stop has to do it here — unless the caller is
      // `ocx stop`, which does it itself once the proxy is proven down.
      const teardown = await performStopTeardown(url, { ownsReceipt: ownsThisReceipt });
      if (teardown.sharedTeardown === "refused") return jsonResponse(teardown, 409, req, config);
      noteExplicitShutdownRequested(); // Accepted stops and signals remain irreversible.
      setTimeout(async () => {
        let shutdownSucceeded = false;
        try {
          shutdownSucceeded = await drainAndShutdown(undefined, config.shutdownTimeoutMs ?? 5000);
        } catch {
          console.warn("[opencodex] shutdown drain failed");
        }
        // A drained proxy whose shared teardown failed did not finish the job. Exiting 0
        // told a supervisor the stop was clean while native Codex or the Grok fence was
        // still pointed at this process (#3008).
        process.exit(shutdownSucceeded && teardown.success ? 0 : 1);
      }, 200);
      return jsonResponse(teardown);
    } finally { releaseStopIntent(); }
  }

  if (url.pathname.startsWith("/api/native-main-profiles")) {
    const { handleNativeProfileAPI } = await import("../codex/native-profile-api");
    return handleNativeProfileAPI(req, url, config, deps.nativeProfileApi);
  }

  if (url.pathname.startsWith("/api/codex-auth/")) {
    // Native-main device reauth (#3898): a dedicated namespace the generic
    // codex-auth dispatch must not swallow (it would 404 as an unknown pool
    // route). Same management origin/auth/session wrapping as every /api/*.
    if (url.pathname === "/api/codex-auth/main/reauth-device") {
      const { handleMainDeviceReauthAPI } = await import("../codex/main-device-reauth-api");
      return handleMainDeviceReauthAPI(req, url, config);
    }
    const { handleCodexAuthAPI } = await import("../codex/auth-api/routes");
    const { ConfigMutationLockError } = await import("../config");
    const { CodexCredentialRefreshLockTimeoutError } = await import("../codex/account-store");
    try {
      return await handleCodexAuthAPI(req, url, config, convergeCodexCatalog, principal, ctx.guiSessionIssuance, deps);
    } catch (error) {
      const tooLarge = managementBodyTooLargeResponse(error, req, config);
      if (tooLarge) return tooLarge;
      // Credential writers remap ConfigMutationLockError to CodexCredentialRefreshLockTimeoutError;
      // treat both as the same retryable busy response.
      if (error instanceof ConfigMutationLockError || error instanceof CodexCredentialRefreshLockTimeoutError) {
        return jsonResponse(
          { error: "Configuration is busy; retry shortly", code: "CONFIG_MUTATION_LOCK_UNAVAILABLE" },
          503,
          req,
          config,
        );
      }
      throw error;
    }
  }

  return null;
}


export { buildClaudeDesktopState, fetchAllModels } from "./management/shared";
