import { isLoginOnlyProviderId } from "../../providers/login-only";
import { hasHumanDashboardSession } from "./consent-session";
import { deleteOAuthAccount, switchRefusal } from "./oauth-account-removal";
import { handleProviderKeyRoutes } from "./provider-key-routes";


import { isAnthropicOAuthInstance, configuredAnthropicInstance, type AnthropicInstanceId } from "../../providers/anthropic-instance";




import { handleAnthropicAccountThreshold } from "./anthropic-account-threshold";
import { handleAnthropicAccountPriority } from "./anthropic-account-priority";






import {
  loginOnlySignInEnded,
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

import { isOAuthCredentialSiblingOf, oauthCredentialSiblingsOf, oauthCredentialSlot } from "../../oauth/credential-siblings";






























import { isAllowedRequestOrigin, jsonResponse, providerManagementConfigError, publicProviderBaseUrl, safeConfigDTO } from "../auth-cors";

import { isPlainRecord, parseDebugLogQuery, tokPerSecondResult, unavailableCostReason, costResult, requestLogDto, stripRegistryOnlyStaticHeaders, fetchAllModels } from "./shared";

import { readManagementJsonBodyOr, readManagementJsonFields } from "./body";




import { dispatchManagementRoute } from "./route-dispatcher";
import type { ManagementContext } from "./context";
import { clearQuotaCachesAfterAccountMutation, canStartManagementOAuth, metaMuseConsentRequired, genericOAuthProviderConfig } from "./oauth-account-routes-support";

async function handleOauthaccountroutesRoute0(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/oauth/accounts/affinity-reset" && req.method === "PUT") {
    const body = await readManagementJsonBodyOr(req, {});
    if (!isPlainRecord(body)) return jsonResponse({ error: "body must be an object" }, 400);
    const provider = typeof body.provider === "string" ? body.provider.trim().toLowerCase() : "";
    if (!isPublicOAuthProvider(provider) || !isAnthropicOAuthInstance(provider)) {
      return jsonResponse({ error: "session-affinity reset is only supported for Anthropic OAuth instances" }, 400);
    }
    const { anthropicRoutingFor } = await import("../../oauth/anthropic-routing");
    if (!await anthropicRoutingFor(provider).resetAnthropicSessionAffinityConfirmed()) {
      return jsonResponse({ code: "affinity_reset_not_persisted", provider, retryable: true }, 503);
    }
    return jsonResponse({ ok: true, provider, affinityResetConfirmed: true });
  }
  return null;
}

async function handleOauthaccountroutesRoute1(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/oauth/accounts/active" && req.method === "PUT") {
    const body = await readManagementJsonFields(req) as { provider?: string; accountId?: string };
    const provider = oauthCredentialSlot((body.provider ?? "").trim().toLowerCase());
    if (!isPublicOAuthProvider(provider)) return jsonResponse({ error: "unknown oauth provider" }, 400);
    if (provider === "anthropic2" && !configuredAnthropicInstance(config, provider)) return jsonResponse({ error: "Anthropic pool instance is not configured" }, 409);
    if (!body.accountId) return jsonResponse({ error: "missing accountId" }, 400);
    if (isLoginOnlyProviderId(provider) && !hasHumanDashboardSession(ctx)
      && principal !== "local-account-switch-capability") return switchRefusal();
    const { getAccountCredentialWithStatus, setActiveAccount } = await import("../../oauth/store");
    const current = getAccountCredentialWithStatus(provider, body.accountId);
    if (!current) return jsonResponse({ error: "account not found" }, 404);
    if (current.paused) return jsonResponse({ error: "account is paused" }, 409);
    const selection = await setActiveAccount(provider, body.accountId, { returnPrevious: true });
    if (!selection) {
      const latest = getAccountCredentialWithStatus(provider, body.accountId);
      if (!latest) return jsonResponse({ error: "account not found" }, 404);
      return jsonResponse({ error: latest.paused ? "account is paused" : "account selection changed" }, 409);
    }
    const { forgetGenericFailoverRoster, seedGenericPoolSelection } = await import("../../oauth/generic-account-failover");
    forgetGenericFailoverRoster(provider);
    // Seed the rotation cursor on the operator's pick, or a sticky round-robin ring hands the
    // very next dispatch back to whatever the pool had chosen. forgetGenericFailoverRoster
    // only drops the presence count; it has never touched the cursor. Same defect the Codex
    // side carries resetCodexRoutingForManualSelection for.
    seedGenericPoolSelection(provider, body.accountId);
    const anthropicRouting = isAnthropicOAuthInstance(provider)
      ? (await import("../../oauth/anthropic-routing")).anthropicRoutingFor(provider) : undefined;
    anthropicRouting?.resetAnthropicRoutingForManualSelection(body.accountId);
    const affinityReset = anthropicRouting?.flushAnthropicManualSelectionReset();
    const { clearModelCache } = await import("../../codex/model-cache");
    const { clearGatherRoutedModelsInflight } = await import("../../codex/catalog");
    clearModelCache(provider);
    for (const row of oauthCredentialSiblingsOf(provider)) clearModelCache(row);
    clearGatherRoutedModelsInflight();
    clearQuotaCachesAfterAccountMutation(provider, false);
    if (affinityReset && !await affinityReset) {
      return jsonResponse({ error: "Account selection was saved, but its session-affinity reset was not persisted. Retry the selection.",
        code: "affinity_reset_not_persisted", provider, activeAccountId: body.accountId,
        selectionCommitted: true, retryable: true }, 503);
    }
    // Nothing replaces a login-only sign-in that has ended, so the user who chose it hears of it at once.
    const needsReauth = isLoginOnlyProviderId(provider) && await loginOnlySignInEnded(provider, body.accountId);
    const receipt = isLoginOnlyProviderId(provider) && principal === "local-account-switch-capability" ? selection : {};
    return jsonResponse({ ok: true, provider, activeAccountId: body.accountId, ...receipt, ...(needsReauth ? { needsReauth } : {}) });
  }
  return null;
}

async function handleOauthaccountroutesRoute2(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/oauth/accounts/auto-switch" && req.method === "PUT") return handleAnthropicAccountThreshold(req, config);
  return null;
}

async function handleOauthaccountroutesRoute3(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/oauth/accounts/priority" && req.method === "PUT") return handleAnthropicAccountPriority(req, config);
  return null;
}

async function handleOauthaccountroutesRoute4(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/oauth/accounts/pause" && req.method === "PUT") {
    const body = await readManagementJsonBodyOr(req, {});
    if (!isPlainRecord(body)) return jsonResponse({ error: "body must be an object" }, 400);
    const provider = oauthCredentialSlot(typeof body.provider === "string" ? body.provider.trim().toLowerCase() : "");
    if (!isPublicOAuthProvider(provider)) return jsonResponse({ error: "unknown oauth provider" }, 400);
    if (typeof body.accountId !== "string" || body.accountId.length === 0) {
      return jsonResponse({ error: "missing accountId" }, 400);
    }
    if (typeof body.paused !== "boolean") return jsonResponse({ error: "paused must be a boolean" }, 400);
    if (body.retryAffinityReset !== undefined && typeof body.retryAffinityReset !== "boolean") {
      return jsonResponse({ error: "retryAffinityReset must be a boolean" }, 400);
    }
    if (body.ifHealthy !== undefined && typeof body.ifHealthy !== "boolean") {
      return jsonResponse({ error: "ifHealthy must be a boolean" }, 400);
    }
    if (body.ifHealthy === true && body.paused !== false) {
      return jsonResponse({ error: "ifHealthy applies only to a resume (paused: false)" }, 400);
    }

    const { isGenericFailoverProvider } = await import("../../oauth/generic-account-failover");
    const effectiveProvider = genericOAuthProviderConfig(provider, config);
    if (!effectiveProvider || !(isAnthropicOAuthInstance(provider) && effectiveProvider.authMode === "oauth"
      || isGenericFailoverProvider(provider, effectiveProvider))) {
      return jsonResponse({ error: "account pause is not supported for this OAuth provider" }, 400);
    }

    const { setAccountPaused } = await import("../../oauth/store");
    let resumeGuard: { generation: string; pauseRevision: string | undefined } | undefined;
    if (body.ifHealthy === true) {
      // Explicit resume gated on an account-bound health read (#8398); an unpaused account needs none.
      const { checkOAuthResumeHealth } = await import("../../oauth/account-resume-health");
      const verdict = await checkOAuthResumeHealth(provider, body.accountId);
      if (verdict && !verdict.ok) {
        return jsonResponse({ error: `account was not resumed: ${verdict.reason}`, code: "resume_refused", reason: verdict.reason,
          provider, accountId: body.accountId }, 409);
      }
      if (!verdict) {
        // Not paused when checked: write nothing, so a pause that lands meanwhile is never cleared unchecked.
        const { getAccountSet } = await import("../../oauth/store");
        const set = getAccountSet(provider);
        if (!set?.accounts.some(account => account.id === body.accountId)) return jsonResponse({ error: "account not found" }, 404);
        return jsonResponse({ ok: true, provider, accountId: body.accountId, paused: false, unchanged: true,
          activeAccountId: set.activeAccountId, activeAccountChanged: false });
      }
      resumeGuard = { generation: verdict.generation, pauseRevision: verdict.pauseRevision };
    }
    const result = await setAccountPaused(provider, body.accountId, body.paused, undefined, resumeGuard);
    if (result.status === "not-found") return jsonResponse({ error: "account not found" }, 404);
    if (result.status === "changed") {
      return jsonResponse({ error: "account was not resumed: account_changed", code: "resume_refused", reason: "account_changed",
        provider, accountId: body.accountId }, 409);
    }

    const anthropicRouting = isAnthropicOAuthInstance(provider)
      ? (await import("../../oauth/anthropic-routing")).anthropicRoutingFor(provider) : undefined;
    let affinityReset: Promise<boolean> | undefined;
    // Explicit retries rebuild reset intent after a server restart lost the in-memory marker.
    if (anthropicRouting && result.activeAccountChanged) {
      anthropicRouting.resetAnthropicRoutingForManualSelection(result.activeAccountId);
      affinityReset = anthropicRouting.flushAnthropicManualSelectionReset();
    } else if (anthropicRouting && body.retryAffinityReset === true) {
      affinityReset = anthropicRouting.resetAnthropicSessionAffinityConfirmed();
    }
    if (result.activeAccountChanged) {
      if (!anthropicRouting) {
        const { seedGenericPoolSelection } = await import("../../oauth/generic-account-failover");
        seedGenericPoolSelection(provider, result.activeAccountId);
      }
      const { clearModelCache } = await import("../../codex/model-cache");
      const { clearGatherRoutedModelsInflight } = await import("../../codex/catalog");
      clearModelCache(provider);
      for (const row of oauthCredentialSiblingsOf(provider)) clearModelCache(row);
      clearGatherRoutedModelsInflight();
      clearQuotaCachesAfterAccountMutation(provider, false);
    }

    // Inactive pauses also publish invalidation before success; an unchanged retry drains it.
    affinityReset ??= anthropicRouting?.flushAnthropicAccountPause();
    if (affinityReset && !await affinityReset) {
      return jsonResponse({ error: "Account pause was saved, but its session-affinity reset was not persisted. Retry with the same pause state and retryAffinityReset: true.",
        code: "affinity_reset_not_persisted", provider, accountId: body.accountId, paused: body.paused,
        activeAccountId: result.activeAccountId, activeAccountChanged: result.activeAccountChanged,
        pauseCommitted: true, retryable: true }, 503);
    }
    return jsonResponse({
      ok: true,
      provider,
      accountId: body.accountId,
      paused: body.paused,
      activeAccountId: result.activeAccountId,
      activeAccountChanged: result.activeAccountChanged,
    });
  }
  return null;
}

async function handleOauthaccountroutesRoute5(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/oauth/accounts/clear-cooldown" && req.method === "POST") {
    const body = await readManagementJsonFields(req) as { provider?: unknown; accountId?: unknown };
    const rawProvider = typeof body.provider === "string" ? body.provider.trim().toLowerCase() : "";
    const provider = oauthCredentialSlot(rawProvider);
    const accountId = typeof body.accountId === "string" ? body.accountId.trim() : "";
    if (!accountId) return jsonResponse({ error: "missing accountId" }, 400);
    if (isAnthropicOAuthInstance(rawProvider)) {
      if (rawProvider === "anthropic2" && !configuredAnthropicInstance(config, rawProvider)) {
        return jsonResponse({ error: "Anthropic pool instance is not configured" }, 409);
      }
      const { anthropicRoutingFor } = await import("../../oauth/anthropic-routing");
      const cleared = anthropicRoutingFor(rawProvider).clearAnthropicAccountCooldown(accountId);
      return jsonResponse({ ok: true, cleared });
    }
    const { clearGenericAccountCooldown, isGenericFailoverProvider } = await import("../../oauth/generic-account-failover");
    const effective = genericOAuthProviderConfig(rawProvider, config) ?? genericOAuthProviderConfig(provider, config);
    if (!provider || !isPublicOAuthProvider(provider) || !effective || !isGenericFailoverProvider(provider, effective)) {
      return jsonResponse({ error: "clear-cooldown is only supported for anthropic and generic OAuth providers" }, 400);
    }
    const cleared = clearGenericAccountCooldown(provider, accountId);
    return jsonResponse({ ok: true, cleared });
  }
  return null;
}

async function handleOauthaccountroutesRoute6(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/oauth/accounts/alias" && req.method === "PUT") {
    const body = await readManagementJsonFields(req) as { provider?: unknown; accountId?: unknown; alias?: unknown };
    const provider = oauthCredentialSlot(typeof body.provider === "string" ? body.provider.trim().toLowerCase() : "");
    const accountId = typeof body.accountId === "string" ? body.accountId.trim() : "";
    const alias = typeof body.alias === "string" ? body.alias.trim() : "";
    if (!isPublicOAuthProvider(provider)) return jsonResponse({ error: "unknown oauth provider" }, 400);
    if (!accountId) return jsonResponse({ error: "missing accountId" }, 400);
    if (typeof body.alias !== "string" || alias.length > 80 || /[\x00-\x1f\x7f]/.test(alias)) {
      return jsonResponse({ error: "alias must be at most 80 printable characters" }, 400);
    }
    const { setAccountAlias } = await import("../../oauth/store");
    if (!(await setAccountAlias(provider, accountId, alias || undefined))) return jsonResponse({ error: "account not found" }, 404);
    return jsonResponse({ ok: true, provider, accountId, alias: alias || null });
  }
  return null;
}

async function handleOauthaccountroutesRoute7(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/oauth/accounts" && req.method === "DELETE") {
    return deleteOAuthAccount(ctx, clearQuotaCachesAfterAccountMutation);
  }
  return null;
}

async function handleOauthaccountroutesRoute8(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
const keyRoute = await handleProviderKeyRoutes(ctx);
if (keyRoute) return keyRoute;
  return null;
}

const routes = [handleOauthaccountroutesRoute0, handleOauthaccountroutesRoute1, handleOauthaccountroutesRoute2, handleOauthaccountroutesRoute3, handleOauthaccountroutesRoute4, handleOauthaccountroutesRoute5, handleOauthaccountroutesRoute6, handleOauthaccountroutesRoute7, handleOauthaccountroutesRoute8] as const;

export async function handleRouteFamily(ctx: ManagementContext): Promise<Response | null> {
  return dispatchManagementRoute(ctx, [
    { method: "*", path: /^(?:\/api\/keys(?:\/.*)?|\/api\/providers\/(?:keys|keychain)(?:\/.*)?)$/, handle: (_ctx, _match) => routes[8](ctx) },
    { method: "*", path: /^(?:\/api\/oauth\/accounts(?:\/(?:affinity-reset|active|auto-switch|priority|pause|clear-cooldown|alias))?|\/api\/keys(?:\/.*)?|\/api\/providers\/(?:keys|keychain)(?:\/.*)?)$/, handle: (_ctx, _match) => routes[0](ctx) },
    { method: "*", path: /^(?:\/api\/oauth\/accounts(?:\/(?:affinity-reset|active|auto-switch|priority|pause|clear-cooldown|alias))?|\/api\/keys(?:\/.*)?|\/api\/providers\/(?:keys|keychain)(?:\/.*)?)$/, handle: (_ctx, _match) => routes[1](ctx) },
    { method: "*", path: /^(?:\/api\/oauth\/accounts(?:\/(?:affinity-reset|active|auto-switch|priority|pause|clear-cooldown|alias))?|\/api\/keys(?:\/.*)?|\/api\/providers\/(?:keys|keychain)(?:\/.*)?)$/, handle: (_ctx, _match) => routes[2](ctx) },
    { method: "*", path: /^(?:\/api\/oauth\/accounts(?:\/(?:affinity-reset|active|auto-switch|priority|pause|clear-cooldown|alias))?|\/api\/keys(?:\/.*)?|\/api\/providers\/(?:keys|keychain)(?:\/.*)?)$/, handle: (_ctx, _match) => routes[3](ctx) },
    { method: "*", path: /^(?:\/api\/oauth\/accounts(?:\/(?:affinity-reset|active|auto-switch|priority|pause|clear-cooldown|alias))?|\/api\/keys(?:\/.*)?|\/api\/providers\/(?:keys|keychain)(?:\/.*)?)$/, handle: (_ctx, _match) => routes[4](ctx) },
    { method: "*", path: /^(?:\/api\/oauth\/accounts(?:\/(?:affinity-reset|active|auto-switch|priority|pause|clear-cooldown|alias))?|\/api\/keys(?:\/.*)?|\/api\/providers\/(?:keys|keychain)(?:\/.*)?)$/, handle: (_ctx, _match) => routes[5](ctx) },
    { method: "*", path: /^(?:\/api\/oauth\/accounts(?:\/(?:affinity-reset|active|auto-switch|priority|pause|clear-cooldown|alias))?|\/api\/keys(?:\/.*)?|\/api\/providers\/(?:keys|keychain)(?:\/.*)?)$/, handle: (_ctx, _match) => routes[6](ctx) },
    { method: "*", path: /^(?:\/api\/oauth\/accounts(?:\/(?:affinity-reset|active|auto-switch|priority|pause|clear-cooldown|alias))?|\/api\/keys(?:\/.*)?|\/api\/providers\/(?:keys|keychain)(?:\/.*)?)$/, handle: (_ctx, _match) => routes[7](ctx) },
  ]);
}
