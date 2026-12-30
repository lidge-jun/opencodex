import { emailMaskingEnabled } from "../../lib/privacy";
import { reconcileLiveStateStores } from "../../lib/state-store-registrations";
import { clearLoginState, isPublicOAuthProvider, oauthAccountInUse, removeOAuthAccount, signOutOfOAuthAccount } from "../../oauth";
import { oauthCredentialSiblingsOf, oauthCredentialSlot } from "../../oauth/credential-siblings";
import { AccountSwitchRefusedError, LoginChangedDuringRemovalError } from "../../oauth/store";
import { isAnthropicOAuthInstance } from "../../providers/anthropic-instance";
import { isLoginOnlyProviderId } from "../../providers/login-only";
import { jsonResponse } from "../auth-cors";
import { hasColabOperator } from "./consent-session";
import type { ManagementContext } from "./context";

export const switchRefusal = () => jsonResponse({ error: "Changing the Google Colab account requires the user (agent_consent_required).", code: "agent_consent_required" }, 409);

type ClearQuota = (provider: string, accountRows: boolean) => void;

async function clearRemovedAccountCaches(provider: string, clearQuota: ClearQuota): Promise<void> {
  const { clearModelCache } = await import("../../codex/model-cache");
  const { clearGatherRoutedModelsInflight } = await import("../../codex/catalog");
  clearModelCache(provider);
  for (const row of oauthCredentialSiblingsOf(provider)) clearModelCache(row);
  clearGatherRoutedModelsInflight();
  clearQuota(provider, true);
  if (provider === "devin" || provider === "devin-cli") {
    const { clearCachedUserJwt, clearCachedCatalog } = await import("../../adapters/devin/cloud-direct");
    clearCachedUserJwt();
    clearCachedCatalog();
  }
}

async function withRemovalConsent<T>(ctx: ManagementContext, provider: string, remove: () => Promise<T>): Promise<T | Response> {
  try {
    if (isLoginOnlyProviderId(provider) && !hasColabOperator(ctx)) return switchRefusal();
    return await remove();
  } catch (error) {
    if (error instanceof AccountSwitchRefusedError) return switchRefusal();
    if (error instanceof LoginChangedDuringRemovalError) return jsonResponse({ error: error.message, code: "login_changed", cleanup: error.cleanup }, 409);
    throw error;
  }
}

export async function logoutOAuthAccount(ctx: ManagementContext, clearQuota: ClearQuota): Promise<Response> {
  const { url, config } = ctx;
  const preventSwitch = url.searchParams.has("providerWithoutSwitch");
  const provider = oauthCredentialSlot((url.searchParams.get(preventSwitch ? "providerWithoutSwitch" : "provider") ?? "").trim().toLowerCase());
  if (preventSwitch && (url.searchParams.has("provider") || !isLoginOnlyProviderId(provider))) {
    return jsonResponse({ error: "invalid guarded logout" }, 400);
  }
  if (!isPublicOAuthProvider(provider)) return jsonResponse({ error: "unknown oauth provider" }, 400);
  const logout = await withRemovalConsent(ctx, provider, () => signOutOfOAuthAccount(provider, undefined, preventSwitch));
  if (logout instanceof Response) return logout;
  const { warning, cleanupIncomplete } = logout;
  reconcileLiveStateStores();
  clearLoginState(provider);
  await clearRemovedAccountCaches(provider, clearQuota);
  const accountInUse = isLoginOnlyProviderId(provider) ? oauthAccountInUse(provider, emailMaskingEnabled(config)) : undefined;
  return jsonResponse({ success: true, ...(accountInUse ? { accountInUse } : {}), ...(cleanupIncomplete ? { removed: true, cleanupIncomplete } : {}), ...(warning ? { warning } : {}) });
}

export async function deleteOAuthAccount(ctx: ManagementContext, clearQuota: ClearQuota): Promise<Response> {
  const { url } = ctx;
  const provider = oauthCredentialSlot((url.searchParams.get("provider") ?? "").trim().toLowerCase());
  const preventSwitch = url.searchParams.has("idWithoutSwitch");
  if (preventSwitch && (url.searchParams.has("id") || !isLoginOnlyProviderId(provider))) {
    return jsonResponse({ error: "invalid guarded account removal" }, 400);
  }
  const id = url.searchParams.get(preventSwitch ? "idWithoutSwitch" : "id") ?? "";
  if (!isPublicOAuthProvider(provider)) return jsonResponse({ error: "unknown oauth provider" }, 400);
  if (!id) return jsonResponse({ error: "missing id" }, 400);
  const retryReset = url.searchParams.get("retryAffinityReset");
  if (retryReset !== null && retryReset !== "true" && retryReset !== "false") {
    return jsonResponse({ error: "retryAffinityReset must be true or false" }, 400);
  }
  if (retryReset === "true" && !isAnthropicOAuthInstance(provider)) {
    return jsonResponse({ error: "session-affinity reset is only supported for Anthropic OAuth instances" }, 400);
  }
  const { getAccountSet } = await import("../../oauth/store");
  const result = await withRemovalConsent(ctx, provider, () => removeOAuthAccount(provider, id, preventSwitch));
  if (result instanceof Response) return result;
  const { removed, warning, cleanupIncomplete } = result;
  if (!removed) return jsonResponse({ error: "account not found" }, 404);
  reconcileLiveStateStores();
  let affinityReset: Promise<boolean> | undefined;
  if (isAnthropicOAuthInstance(provider)) {
    const { anthropicRoutingFor } = await import("../../oauth/anthropic-routing");
    const routing = anthropicRoutingFor(provider);
    routing.clearAnthropicAccountCooldown(id);
    routing.clearAnthropicSessionAffinityForAccount(id);
    affinityReset = retryReset === "true" ? routing.resetAnthropicSessionAffinityConfirmed()
      : routing.flushAnthropicManualSelectionReset();
  }
  if (!getAccountSet(provider)) clearLoginState(provider);
  await clearRemovedAccountCaches(provider, clearQuota);
  if (affinityReset && !await affinityReset) {
    return jsonResponse({ code: "affinity_reset_not_persisted", provider, accountId: id,
      deletionCommitted: true, retryable: true }, 503);
  }
  return jsonResponse({ ok: true, ...(retryReset === "true" ? { affinityResetConfirmed: true } : {}), ...(cleanupIncomplete ? { removed: true, cleanupIncomplete } : {}), ...(warning ? { warning } : {}) });
}
