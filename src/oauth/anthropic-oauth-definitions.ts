import { deriveOAuthDefaultModel, deriveOAuthProviderConfig } from "../providers/derive";
import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";
import { ANTHROPIC_CODE_REDIRECT_URI, loginAnthropic, refreshAnthropicToken } from "./anthropic";
import type { OAuthProviderDef } from "./provider-table";

/** Both pools use the same flow; only A may import the local Claude credential. */
export function anthropicOAuthDefinition(instance: AnthropicInstanceId): OAuthProviderDef {
  const providerConfig = deriveOAuthProviderConfig(instance);
  const defaultModel = deriveOAuthDefaultModel(instance);
  if (!providerConfig || !defaultModel) throw new Error(`OAuth provider missing from registry: ${instance}`);
  return {
    login: (ctrl, opts) => loginAnthropic(ctrl, {
      instance, importLocal: instance === "anthropic2" || opts?.forceLogin ? "off" : "fallback",
      codeMode: opts?.codeMode === true,
    }),
    refresh: refreshAnthropicToken,
    codeRedirectUri: ANTHROPIC_CODE_REDIRECT_URI,
    providerConfig,
    defaultModel,
    // Subscription OAuth must never generate unattended traffic by default.
    defaultRefreshPolicy: "disabled",
  };
}

export { AnthropicInstanceCollisionError, assertAnthropicInstanceLoginConfig } from "./store-anthropic-instance";
