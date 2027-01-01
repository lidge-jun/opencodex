





import { hasHumanDashboardSession } from "./consent-session";

import { isAnthropicOAuthInstance, configuredAnthropicInstance, type AnthropicInstanceId } from "../../providers/anthropic-instance";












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












import { clearAccountQuotaCache, clearProviderQuotaCache, clearProviderQuotaCacheFor, fetchProviderAccountQuotas, fetchProviderQuotaReports, providerOAuthAccountQuotaMode, readPassiveProviderAccountQuotas } from "../../providers/quota";




















import { isAllowedRequestOrigin, jsonResponse, providerManagementConfigError, publicProviderBaseUrl, safeConfigDTO } from "../auth-cors";



import type { ManagementContext } from "./context";






export function isDevinCloudDirectProvider(provider: string): boolean {
  return provider === "devin" || provider === "devin-cli";
}

export function clearQuotaCachesAfterAccountMutation(provider: string, accountRows: boolean): void {
  if (provider === "anthropic2") {
    clearProviderQuotaCacheFor(provider);
    clearAccountQuotaCache(provider);
    return;
  }
  clearProviderQuotaCache();
  if (accountRows) clearAccountQuotaCache(provider);
}

export async function clearDevinCloudDirectCaches(): Promise<void> {
  const { clearCachedUserJwt, clearCachedCatalog } = await import("../../adapters/devin/cloud-direct");
  clearCachedUserJwt();
  clearCachedCatalog();
}

export function canStartManagementOAuth(provider: string, ctx: ManagementContext): boolean {
  return provider !== "meta-muse" || hasHumanDashboardSession(ctx);
}

export function metaMuseConsentRequired(provider: string, ctx: ManagementContext): Response | null {
  if (canStartManagementOAuth(provider, ctx)) return null;
  return jsonResponse({
    error: "Meta Muse login requires acknowledgement in the OpenCodex dashboard.",
    code: "oauth_consent_required",
  }, 403);
}

export function genericOAuthProviderConfig(provider: string, config: ManagementContext["config"]) {
  const configured = config.providers[provider];
  if (provider === "anthropic2" && !configuredAnthropicInstance(config, provider)) return undefined;
  if (configured) return configured;
  const definition = OAUTH_PROVIDERS[provider];
  return definition?.resolveProviderConfig?.(config) ?? definition?.providerConfig;
}
