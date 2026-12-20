import { isAnthropicOAuthInstance, configuredAnthropicInstance, type AnthropicInstanceId } from "../../providers/anthropic-instance";
import type { OcxConfig } from "../../types";
import { effectiveAnthropicAccountThresholdForInstance } from "../../oauth/anthropic-account-threshold";
import { effectiveGenericAccountThreshold, genericProviderAutoSwitchThreshold, parseAccountAutoSwitchThreshold } from "../../oauth/account-auto-switch";
import { isGenericFailoverProvider } from "../../oauth/generic-account-failover";
import { OAUTH_PROVIDERS } from "../../oauth";
import { setAnthropicAccountThresholdForInstance, setGenericAccountThreshold } from "../../oauth/store";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBodyOr } from "./body";

/** Account-owned policy writes share the auth-store lock, not a config/auth split transaction. */
export async function handleOAuthAccountThreshold(req: Request, config: OcxConfig): Promise<Response> {
  const body = await readManagementJsonBodyOr(req, {});
  if (!body || typeof body !== "object" || Array.isArray(body)) return jsonResponse({ error: "body must be an object" }, 400);
  const fields = body as Record<string, unknown>;
  const provider = fields.provider;
  if (typeof provider !== "string" || !provider.trim()) return jsonResponse({ error: "account threshold requires an OAuth pool provider" }, 400);
  const definition = OAUTH_PROVIDERS[provider];
  const effectiveProvider = config.providers[provider]
    ?? definition?.resolveProviderConfig?.(config) ?? definition?.providerConfig;
  const anthropic = isAnthropicOAuthInstance(provider) && effectiveProvider?.authMode === "oauth"
    && (provider !== "anthropic2" || configuredAnthropicInstance(config, provider) === "anthropic2");
  const generic = !anthropic && effectiveProvider?.authMode === "oauth"
    && isGenericFailoverProvider(provider, effectiveProvider);
  if (!anthropic && !generic) return jsonResponse({ error: "account threshold requires an OAuth pool provider" }, 400);
  if (typeof fields.accountId !== "string" || !fields.accountId.trim()) return jsonResponse({ error: "missing accountId" }, 400);
  const threshold = parseAccountAutoSwitchThreshold(fields.threshold);
  if (fields.threshold !== null && threshold === null) return jsonResponse({ error: "threshold must be an integer 0-100 or null" }, 400);
  const found = anthropic
    ? await setAnthropicAccountThresholdForInstance(provider as AnthropicInstanceId, fields.accountId, threshold)
    : await setGenericAccountThreshold(provider, fields.accountId, threshold);
  if (!found) return jsonResponse({ error: "account not found" }, 404);
  const override = { autoSwitchThresholdOverride: threshold ?? undefined };
  return jsonResponse({
    ok: true, provider, accountId: fields.accountId,
    autoSwitchThresholdOverride: threshold,
    effectiveAutoSwitchThreshold: anthropic
      ? effectiveAnthropicAccountThresholdForInstance(provider as AnthropicInstanceId, config, override)
      : effectiveGenericAccountThreshold(config, provider, override),
    autoSwitchThreshold: anthropic
      ? effectiveAnthropicAccountThresholdForInstance(provider as AnthropicInstanceId, config)
      : genericProviderAutoSwitchThreshold(config, provider),
  });
}

/** Compatibility alias for existing imports. */
export const handleAnthropicAccountThreshold = handleOAuthAccountThreshold;
