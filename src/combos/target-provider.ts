import { codexAccountNamespaceAccountId } from "../codex/account-namespace-match";
import { isBareOpenAiFamilyModel } from "../codex/control-plane-models";
import { OPENAI_CODEX_PROVIDER_ID } from "../providers/openai-tiers";
import { isCanonicalOpenAiAccountProvider } from "../providers/openai-forward-destination";
import { resolveProviderSelectorName } from "../providers/provider-selector";
import type { OcxComboTarget, OcxConfig, OcxProviderConfig } from "../types";

export interface ComboCodexAccountBinding {
  readonly namespace: string;
  readonly accountId: string;
}

export function comboCodexAccountBindingForTarget(
  namespaces: unknown,
  provider: string,
): ComboCodexAccountBinding | undefined {
  const accountId = codexAccountNamespaceAccountId(namespaces, provider);
  return accountId === undefined ? undefined : { namespace: provider, accountId };
}

export interface ResolvedComboTargetProvider {
  /** True when the target names a configured Codex account namespace. */
  readonly namespaced: boolean;
  /** Physical provider key used for the provider row and dispatch. */
  readonly providerName: string;
  readonly provider: OcxProviderConfig | undefined;
  readonly codexAccountNamespace?: string;
  readonly codexAccountId?: string;
}

/**
 * Resolve a combo target's provider selector through the same account-namespace owner the
 * direct router uses. A namespace target dispatches through the canonical OpenAI provider with
 * one fixed stored account; an ordinary target keeps its configured provider key.
 */
export function resolveComboTargetProvider(
  config: Pick<OcxConfig, "providers"> & Partial<Pick<OcxConfig, "codexAccountNamespaces">>,
  target: Pick<OcxComboTarget, "provider">,
): ResolvedComboTargetProvider {
  const accountId = codexAccountNamespaceAccountId(config.codexAccountNamespaces, target.provider);
  if (accountId !== undefined) {
    return {
      namespaced: true,
      providerName: OPENAI_CODEX_PROVIDER_ID,
      provider: config.providers[OPENAI_CODEX_PROVIDER_ID],
      codexAccountNamespace: target.provider,
      codexAccountId: accountId,
    };
  }
  const providerName = resolveProviderSelectorName(config.providers, target.provider);
  return {
    namespaced: false,
    providerName: providerName ?? target.provider,
    provider: providerName === undefined ? undefined : config.providers[providerName],
  };
}

/** A namespace target needs the canonical OpenAI forward provider and a native OpenAI model id. */
export function comboAccountNamespaceTargetUsable(
  resolved: ResolvedComboTargetProvider,
  target: Pick<OcxComboTarget, "model">,
): boolean {
  if (!resolved.namespaced) return true;
  if (!isBareOpenAiFamilyModel(target.model)) return false;
  const provider = resolved.provider;
  if (!provider || provider.disabled === true) return false;
  return isCanonicalOpenAiAccountProvider(provider);
}

/** Reject a bridged Combo child that no longer resolves to its selected fixed account. */
export function assertComboCodexAccountBinding(
  route: { codexAccountNamespace?: string; codexAccountId?: string },
  expected: { namespace: string; accountId: string } | undefined,
): void {
  if (expected && (route.codexAccountNamespace !== expected.namespace
    || route.codexAccountId !== expected.accountId)) {
    throw new Error("Combo target Codex account binding changed before dispatch");
  }
}
