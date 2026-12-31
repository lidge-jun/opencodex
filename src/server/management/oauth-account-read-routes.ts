

import { genericPoolSnapshot } from "../../providers/account-pool/unified-pool-contract";
import { MUSE_PROVIDER_ID } from "../../providers/quota-unified/muse-observation";
import { rosterCircuits } from "./roster-circuits";


import { runPassiveReadSync } from "../../lib/passive-read";
import { isAnthropicOAuthInstance, configuredAnthropicInstance, type AnthropicInstanceId } from "../../providers/anthropic-instance";



import { effectiveAnthropicAccountThresholdForInstance } from "../../oauth/anthropic-account-threshold";


import { normalizeAccountPriority } from "../../oauth/pool-kernel";




import {
  DEFAULT_SUBAGENT_MODELS,
  codexAutoStartEnabled,
  multiAgentGuidanceEnabled,
  providerBaseUrlConfigError,
  providerHeadersConfigError,
  readConfigDiagnostics,
  reconcileLiveConfigFromDisk,
  saveConfigPreservingClaudeCode,
} from "../../config";
import {
  clearLoginState,
  getLoginStatus,
  isCodeLoginFlow,
  isPublicOAuthProvider,
  listOAuthProviders,
  loginFlowAccountId,
  OAUTH_PROVIDERS,
  publicOAuthAuthenticationErrorMessage,
  startLoginFlow,
  submitLoginCode,
  submitManualLoginCode,
  supportsCodeLoginMode,
  supportsDeviceLoginMode,
  waitForLoginSettled,
} from "../../oauth";
import { OAuthMutationBusyError, removeCredential } from "../../oauth/store";
import { isOAuthCredentialSiblingOf, oauthCredentialSiblingsOf, oauthCredentialSlot } from "../../oauth/credential-siblings";

import { cancelKiroDeviceLogin, kiroDeviceConfigBaseline, selectKiroDeviceProfile, startKiroDeviceLogin, statusKiroDeviceLogin, type KiroDeviceMethod } from "../../oauth/kiro-device-login";


import { accountDisplayLabel, emailMaskingEnabled, maskedAccountLabel } from "../../lib/privacy";
import { reconcileLiveStateStores } from "../../lib/state-store-registrations";
import { enrichProviderFromCatalog, listKeyLoginProviders } from "../../oauth/key-providers";



import { clearAccountQuotaCache, clearProviderQuotaCache, clearProviderQuotaCacheFor, fetchProviderAccountQuotas, fetchProviderQuotaReports, providerOAuthAccountQuotaMode, readPassiveProviderAccountQuotas } from "../../providers/quota";




















import { isAllowedRequestOrigin, jsonResponse, providerManagementConfigError, publicProviderBaseUrl, safeConfigDTO } from "../auth-cors";








import { dispatchManagementRoute } from "./route-dispatcher";
import type { ManagementContext } from "./context";
import { isDevinCloudDirectProvider, clearQuotaCachesAfterAccountMutation, clearDevinCloudDirectCaches, canStartManagementOAuth, metaMuseConsentRequired, genericOAuthProviderConfig } from "./oauth-account-routes-support";

async function handleOauthaccountroutesRoute0(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/accounts/events" && req.method === "GET") {
    const { accountSelectionStream } = await import("./account-selection-stream");
    return accountSelectionStream(req, () => ctx.sessionControl?.isCurrent(req, config) === true);
  }
  return null;
}

async function handleOauthaccountroutesRoute1(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/oauth/providers" && req.method === "GET") {
    // Discovery reflects this principal's admission; hiding a button is not the
    // consent boundary, which remains independently enforced on both POST routes.
    return jsonResponse({ providers: listOAuthProviders().filter(provider => canStartManagementOAuth(provider, ctx)) });
  }
  return null;
}

async function handleOauthaccountroutesRoute2(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/key-providers" && req.method === "GET") {
    return jsonResponse({ providers: listKeyLoginProviders() });
  }
  return null;
}

async function handleOauthaccountroutesRoute3(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/oauth/status" && req.method === "GET") {
    const provider = oauthCredentialSlot((url.searchParams.get("provider") ?? "").trim().toLowerCase());
    if (!isPublicOAuthProvider(provider)) return jsonResponse({ error: "unknown oauth provider" }, 400);
    if (provider === "kiro" && url.searchParams.has("flowId")) {
      const flowId = url.searchParams.get("flowId") ?? "";
      const baseline = kiroDeviceConfigBaseline(flowId, principal ?? "admin-token");
      const status = await statusKiroDeviceLogin(flowId, principal ?? "admin-token");
      if (!status) return jsonResponse({ error: "unknown login flow" }, 404);
      if (status.state === "done") {
        reconcileLiveConfigFromDisk(config, baseline ?? structuredClone(config));
        reconcileLiveStateStores();
      }
      return jsonResponse(status);
    }
    // Resolved here, at the request boundary that already holds the config, and passed down.
    // getLoginStatus stays free of config I/O. This route does not re-mask afterwards: it
    // consumes the already-projected status rather than redacting a second time.
    const flowId = url.searchParams.get("flowId") ?? undefined;
    if (provider === "m365-copilot") {
      const maskEmails = emailMaskingEnabled(config);
      if (flowId === undefined && url.searchParams.get("summary") === "1") {
        return jsonResponse(getLoginStatus(provider, maskEmails, ""));
      }
      if (!flowId || flowId.length > 128) return jsonResponse({ error: "unknown login flow" }, 404);
      const status = getLoginStatus(provider, maskEmails, flowId);
      return status.flowId === flowId ? jsonResponse(status) : jsonResponse({ error: "unknown login flow" }, 404);
    }
    const status = getLoginStatus(provider, emailMaskingEnabled(config), provider === "xai" || provider === "grok-legacy-oauth" ? flowId : undefined);
    return jsonResponse(status);
  }
  return null;
}

async function handleOauthaccountroutesRoute4(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/oauth/logout" && req.method === "POST") {
    // A sibling row (kimi-responses) has no login of its own: logging out of it removes the
    // active account of the shared slot, exactly as the neighbouring account routes map it.
    const provider = oauthCredentialSlot((url.searchParams.get("provider") ?? "").trim().toLowerCase());
    if (!isPublicOAuthProvider(provider)) return jsonResponse({ error: "unknown oauth provider" }, 400);
    await removeCredential(provider);
    reconcileLiveStateStores();
    clearLoginState(provider);
    const { clearModelCache } = await import("../../codex/model-cache");
    const { clearGatherRoutedModelsInflight } = await import("../../codex/catalog");
    clearModelCache(provider);
    for (const row of oauthCredentialSiblingsOf(provider)) clearModelCache(row);
    clearGatherRoutedModelsInflight();
    // Drop cached/last-good quota rows tied to the removed credential.
    clearQuotaCachesAfterAccountMutation(provider, true);
    if (isDevinCloudDirectProvider(provider)) await clearDevinCloudDirectCaches();
    return jsonResponse({ success: true });
  }
  return null;
}

async function handleOauthaccountroutesRoute5(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/oauth/accounts" && req.method === "GET") {
    const provider = oauthCredentialSlot((url.searchParams.get("provider") ?? "").trim().toLowerCase());
    if (!isPublicOAuthProvider(provider)) return jsonResponse({ error: "unknown oauth provider" }, 400);
    const showOrganizationName = principal === "gui-session" || principal === "admin-token";
    const quotaMode = providerOAuthAccountQuotaMode(provider);
    const quotaProvider = config.providers[provider];
    const { getAccountSet } = await import("../../oauth/store");
    const { isGenericFailoverProvider, kiroAutoSelection } = await import("../../oauth/generic-account-failover");
    const effectiveProvider = genericOAuthProviderConfig(provider, config);
    const supportsPause = effectiveProvider !== undefined
      && (isAnthropicOAuthInstance(provider) && effectiveProvider.authMode === "oauth"
        || isGenericFailoverProvider(provider, effectiveProvider));
    const {
      oauthAccountHealthFields,
      projectOAuthAccountHealth,
      projectStoredOAuthAccountStatus,
    } = await import("../../oauth/health");
    const projectAccounts = () => {
      const set = getAccountSet(provider);
      const maskEmails = emailMaskingEnabled(config);
      const current = getLoginStatus(provider, maskEmails);
      const now = Date.now();
      const snapshot = provider === MUSE_PROVIDER_ID
        ? runPassiveReadSync(() => genericPoolSnapshot(config, provider, now, set)) : undefined;
      const accounts = (current.accounts ?? []).map(({ organizationName, ...summary }) => {
        const full = set?.accounts.find(account => account.id === summary.id);
        const status = full ? projectStoredOAuthAccountStatus(provider, full, now, {
          genericCooldown: snapshot?.cooldowns.get(full.id),
        }) : undefined;
        const health = status?.health ?? projectOAuthAccountHealth({
          needsReauth: summary.needsReauth === true,
          reauthReason: summary.needsReauth === true ? "refresh_failed" : undefined,
        });
        const maskedLabel = maskedAccountLabel(full?.credential.email);
        // `maskedLabel` stays masked for tray surfaces; `accountLabel` follows privacy.maskEmails.
        const accountLabel = accountDisplayLabel(full?.credential.email, maskEmails);
        return { ...summary, ...(maskedLabel ? { maskedLabel } : {}), ...(accountLabel ? { accountLabel } : {}),
          ...(showOrganizationName && organizationName ? { organizationName } : {}),
          ...oauthAccountHealthFields(provider, summary.id, health), circuitState: status?.circuitState, quotaMode,
          ...(supportsPause ? { paused: full?.paused === true, ...(full?.pauseDetails ? { pauseDetails: full.pauseDetails,
            ...(full.pauseEvidence ? { pauseEvidence: full.pauseEvidence } : {}) } : {}) } : {}),
          ...(isAnthropicOAuthInstance(provider) && supportsPause ? { autoSwitchThresholdOverride: full?.autoSwitchThresholdOverride ?? null,
            effectiveAutoSwitchThreshold: effectiveAnthropicAccountThresholdForInstance(provider as AnthropicInstanceId, config, full),
            autoSwitchThreshold: effectiveAnthropicAccountThresholdForInstance(provider as AnthropicInstanceId, config),
            priority: normalizeAccountPriority(full?.priority) } : {}),
          ...(provider === "kiro" && full ? kiroAutoSelection(full) : {}) };
      });
      return {
        ...(provider === "anthropic2" ? { provider } : {}), activeAccountId: current.activeAccountId ?? null,
        accounts, ...rosterCircuits(req, config, provider, accounts, snapshot?.circuits),
      };
    };
    // Per-account rate limits: Anthropic reports usage per credential, so every logged-in
    // account can show its own 5h/weekly bars (not just the active one). Opt-in via ?quota=1
    // so the plain account list stays a cheap local read; ?refresh=1 bypasses the TTL.
    const wantQuota = url.searchParams.get("quota") === "1" && quotaMode === "probe";
    // Meta publishes no quota endpoint: its usage is observed in-band on streaming turns
    // and read back from the cache here. `?refresh=1` is accepted and ignored on this
    // path rather than rejected -- the GUI sends it for every provider on a manual
    // refresh, and a 400 would report an error for what is simply a no-op.
    const passiveQuota = url.searchParams.get("quota") === "1" && quotaMode === "passive";
    if (!wantQuota && !passiveQuota) {
      // The Antigravity CLI probe resolves its target through this GET before posting the probe.
      const projected = provider === "google-antigravity" ? runPassiveReadSync(projectAccounts) : projectAccounts();
      return jsonResponse(projected);
    }
    const forceRefresh = url.searchParams.get("refresh") === "1";
    // Probing may refresh the active credential and mark needsReauth — project health
    // from the post-probe store so the response is not stale.
    const rows = passiveQuota
      ? readPassiveProviderAccountQuotas(provider)
      : await fetchProviderAccountQuotas(provider, forceRefresh, quotaProvider, config);
    const byId = new Map(rows.map(row => [row.accountId, row]));
    const projected = projectAccounts();
    return jsonResponse({
      ...projected,
      accounts: projected.accounts.map(account => {
        const row = byId.get(account.id);
        if (!row) return passiveQuota ? { ...account, quotaUnknownReason: "passive_not_observed" } : account;
        if (config.providers[provider] !== quotaProvider || row.isCurrent?.() === false) {
          return { ...account, quota: null, quotaUnavailable: true };
        }
        return {
          ...account,
          quota: row.quota,
          ...(quotaMode === "probe" ? { quotaUnavailable: row.unavailable === true,
            ...(row.unavailable && row.quotaFailure && row.quotaFailureIsCurrent?.() === true ? { quotaFailure: row.quotaFailure } : {}),
          } : {}),
        };
      }),
    });
  }
  return null;
}

const routes = [handleOauthaccountroutesRoute0, handleOauthaccountroutesRoute1, handleOauthaccountroutesRoute2, handleOauthaccountroutesRoute3, handleOauthaccountroutesRoute4, handleOauthaccountroutesRoute5] as const;

export async function handleRouteFamily(ctx: ManagementContext): Promise<Response | null> {
  return dispatchManagementRoute(ctx, [
    { method: "*", path: /^(?:\/api\/accounts\/events|\/api\/oauth\/providers|\/api\/key-providers|\/api\/oauth\/status|\/api\/oauth\/accounts|\/api\/oauth\/logout)$/, handle: (_ctx, _match) => routes[0](ctx) },
    { method: "*", path: /^(?:\/api\/accounts\/events|\/api\/oauth\/providers|\/api\/key-providers|\/api\/oauth\/status|\/api\/oauth\/accounts|\/api\/oauth\/logout)$/, handle: (_ctx, _match) => routes[1](ctx) },
    { method: "*", path: /^(?:\/api\/accounts\/events|\/api\/oauth\/providers|\/api\/key-providers|\/api\/oauth\/status|\/api\/oauth\/accounts|\/api\/oauth\/logout)$/, handle: (_ctx, _match) => routes[2](ctx) },
    { method: "*", path: /^(?:\/api\/accounts\/events|\/api\/oauth\/providers|\/api\/key-providers|\/api\/oauth\/status|\/api\/oauth\/accounts|\/api\/oauth\/logout)$/, handle: (_ctx, _match) => routes[3](ctx) },
    { method: "*", path: /^(?:\/api\/accounts\/events|\/api\/oauth\/providers|\/api\/key-providers|\/api\/oauth\/status|\/api\/oauth\/accounts|\/api\/oauth\/logout)$/, handle: (_ctx, _match) => routes[4](ctx) },
    { method: "*", path: /^(?:\/api\/accounts\/events|\/api\/oauth\/providers|\/api\/key-providers|\/api\/oauth\/status|\/api\/oauth\/accounts|\/api\/oauth\/logout)$/, handle: (_ctx, _match) => routes[5](ctx) },
  ]);
}
