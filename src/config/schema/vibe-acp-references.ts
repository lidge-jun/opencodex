/**
 * Configuration rules for the Mistral Vibe (ACP, local) provider (#9569).
 *
 * Pure and structural, like the Antigravity ACP rules it shares its combo and unattended-selector
 * checks with. A Vibe provider is the canonical `mistral-vibe-acp` row (whatever adapter it was
 * saved with) or any row whose adapter is `vibe-acp`. Vibe owns its sign-in, so the row carries no
 * credential; and because a Vibe turn must never move to the Mistral API (or any other paid route),
 * the row cannot be a combo target, a combo decision model, or the target of any unattended selector.
 */
import {
  agyAcpProviderFieldIssues, agyAcpUnattendedTargetIssues, localAcpComboIssues, localAcpUnattendedTargetIssues,
  type AgyAcpConfigIssue, type ConfigLike,
} from "./agy-acp-references";
import {
  codexAppServerProviderFieldIssues,
  codexAppServerUnattendedTargetIssues,
} from "./codex-app-server-references";

export const VIBE_ACP_PROVIDER_ID = "mistral-vibe-acp";
export const VIBE_ACP_ADAPTER = "vibe-acp";
export const VIBE_ACP_SIGN_IN = "Mistral Vibe (ACP) uses Vibe's own sign-in: run `vibe` once on the proxy host. OpenCodex stores no API key for it.";

const LABEL = "Mistral Vibe (ACP)";
const CREDENTIAL_MESSAGE = "The Mistral Vibe (ACP) provider uses Vibe's own sign-in: it takes no API key, key pool, account or OAuth setting.";

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

export function isVibeAcpProvider(name: string, provider: unknown): boolean {
  return name === VIBE_ACP_PROVIDER_ID || (isRecord(provider) && provider.adapter === VIBE_ACP_ADAPTER);
}

function vibeProviders(config: ConfigLike): Array<[string, Record<string, unknown>]> {
  return isRecord(config.providers)
    ? Object.entries(config.providers).filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]) && isVibeAcpProvider(entry[0], entry[1]))
    : [];
}

/** Credential and account settings a Vibe row cannot hold. The disk loader repairs just these leaves. */
export function vibeAcpProviderFieldIssues(config: ConfigLike): AgyAcpConfigIssue[] {
  const issues: AgyAcpConfigIssue[] = [];
  for (const [name, provider] of vibeProviders(config)) {
    const at = (field: string) => ["providers", name, field];
    if (provider.apiKey !== undefined && (typeof provider.apiKey !== "string" || provider.apiKey.trim())) issues.push({ path: at("apiKey"), message: CREDENTIAL_MESSAGE });
    for (const field of ["apiKeyPool", "oauthAccountFailover", "anthropicAccountPool", "codexAccountMode"]) {
      if (provider[field] !== undefined) issues.push({ path: at(field), message: CREDENTIAL_MESSAGE });
    }
    if (provider.authMode !== undefined && provider.authMode !== "key") issues.push({ path: at("authMode"), message: CREDENTIAL_MESSAGE });
  }
  return issues;
}

/** Selectors that would send an unattended helper or subagent to Vibe. */
export function vibeAcpUnattendedTargetIssues(config: ConfigLike): AgyAcpConfigIssue[] {
  return localAcpUnattendedTargetIssues(config, isVibeAcpProvider, LABEL);
}

/** Every Vibe rule; empty when no Vibe provider is configured. */
export function vibeAcpConfigIssues(config: ConfigLike): AgyAcpConfigIssue[] {
  const acp = new Set(vibeProviders(config).map(([name]) => name));
  if (acp.size === 0) return [];
  return vibeAcpProviderFieldIssues(config).concat(localAcpComboIssues(config, acp, LABEL), vibeAcpUnattendedTargetIssues(config));
}

/** Unattended-selector issues for local CLI/ACP providers (Antigravity, Mistral Vibe, Codex App Server). */
export function localAcpProvidersUnattendedTargetIssues(config: ConfigLike): AgyAcpConfigIssue[] {
  return agyAcpUnattendedTargetIssues(config)
    .concat(vibeAcpUnattendedTargetIssues(config), codexAppServerUnattendedTargetIssues(config));
}

/** Provider-field issues for local CLI/ACP providers. */
export function localAcpProvidersFieldIssues(config: ConfigLike): AgyAcpConfigIssue[] {
  return agyAcpProviderFieldIssues(config)
    .concat(vibeAcpProviderFieldIssues(config), codexAppServerProviderFieldIssues(config));
}
