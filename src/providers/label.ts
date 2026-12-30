import { ACCOUNT_LOG_LABEL_RE, CODEX_ACCOUNT_LOG_LABEL_RE, KEY_ACCOUNT_LOG_LABEL_RE, apiKeyAccountLogLabel, oauthAccountLogLabel } from "../codex/account-label";
import type { OcxProviderConfig } from "../types";
import { captureCacheAffinityIdentity } from "./cache-affinity-identity";
import { isAnthropicInstanceId } from "./anthropic-instance-id";

export function canonicalUsageProviderLabel(provider: string): string {
  return provider === "chatgpt" || provider === "openai-multi" ? "openai" : provider;
}

const LEGACY_MAIN_ACCOUNT_PROVIDER_LABELS = new Set(["openai-main", "chatgpt-main", "openai-multi-main"]);

export function usesApiKeyAccount(provider: Pick<OcxProviderConfig, "authMode" | "_apiKeyAttempt">): boolean {
  return provider.authMode === "key"
    || (provider.authMode === undefined && !!provider._apiKeyAttempt?.reference);
}

/** Key identity comes from the captured selection, before env/keychain resolution. */
export function stampApiKeyAccountLabel(
  logCtx: { accountLogLabel?: string; affinityKeyEntryId?: string; affinityProviderName?: string },
  providerName: string,
  provider: OcxProviderConfig,
): void {
  captureCacheAffinityIdentity(logCtx, providerName, provider);
  if (usesApiKeyAccount(provider)) {
    logCtx.accountLogLabel = apiKeyAccountLogLabel(providerName, provider._apiKeyAttempt);
    logCtx.affinityKeyEntryId = provider._apiKeyAttempt?.entryId;
    logCtx.affinityProviderName = providerName;
  } else {
    if (KEY_ACCOUNT_LOG_LABEL_RE.test(logCtx.accountLogLabel ?? "")) delete logCtx.accountLogLabel;
    delete logCtx.affinityKeyEntryId;
    delete logCtx.affinityProviderName;
  }
}

/** The account-qualified provider label a pool dispatch stamped for this request, or undefined. */
export function poolAccountProviderLabel(
  loggedProvider: string | undefined,
  configuredProvider: string,
): string | undefined {
  if (!loggedProvider?.startsWith(`${configuredProvider}-`)) return undefined;
  return ACCOUNT_LOG_LABEL_RE.test(loggedProvider.slice(configuredProvider.length + 1))
    ? loggedProvider : undefined;
}

export function baseProviderLabel(provider: string): string {
  const canonical = canonicalUsageProviderLabel(provider);
  if (canonical !== provider) return canonical;
  const cut = provider.lastIndexOf("-");
  if (cut <= 0) return canonicalUsageProviderLabel(provider);
  const suffix = provider.slice(cut + 1);
  // `-main` was the legacy log label for the main Codex account (MAIN_CODEX_ACCOUNT_ID).
  if (LEGACY_MAIN_ACCOUNT_PROVIDER_LABELS.has(provider)) {
    return canonicalUsageProviderLabel(provider.slice(0, cut));
  }
  return CODEX_ACCOUNT_LOG_LABEL_RE.test(suffix) ? canonicalUsageProviderLabel(provider.slice(0, cut)) : provider;
}

/**
 * The opaque Anthropic pool account tag: the `p<hex6>` label `formatAnthropicProviderForLog` already
 * folded into an account-qualified provider such as `anthropic-p2e22d0`.
 */
export function anthropicAccountTag(provider: string | undefined): `p${string}` | undefined {
  const cut = provider?.lastIndexOf("-") ?? -1;
  if (!provider || cut <= 0 || !isAnthropicInstanceId(provider.slice(0, cut))) return undefined;
  const tag = provider.slice(cut + 1);
  return CODEX_ACCOUNT_LOG_LABEL_RE.test(tag) ? tag as `p${string}` : undefined;
}

export function anthropicAccountTagField(provider: string | undefined): { accountTag?: `p${string}` } {
  const accountTag = anthropicAccountTag(provider);
  return accountTag ? { accountTag } : {};
}

/**
 * Stamp the per-account usage label for a non-Codex OAuth provider. Call this where the resolved
 * credential is known and NOT inside a failover gate.
 */
export function stampOAuthAccountLabel(
  logCtx: { accountLogLabel?: string },
  providerName: string,
  provider: Pick<OcxProviderConfig, "authMode">,
  accountId: string | undefined,
): void {
  if (!accountId) return;
  if (provider.authMode !== "oauth") return;
  const base = baseProviderLabel(providerName);
  if (base === "openai" || (base === "anthropic" || base === "anthropic2")) return;
  logCtx.accountLogLabel = oauthAccountLogLabel(accountId, base);
}
