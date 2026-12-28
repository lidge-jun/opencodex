/**
 * Configuration rules for the standalone `Codex (App Server)` (`codex-app-server`) provider.
 *
 * Enforces D8 (SIWC no-account-rotation and no fallback into `openai` Codex OAuth or other
 * providers) structurally in config validation:
 * - A `codex-app-server` row owns its own isolated `CODEX_HOME` sign-in and carries no API key,
 *   key pool, OAuth failover, or `codexAccountMode` setting.
 * - It cannot participate in failover combos, combo decision models, subagent fallbacks, or
 *   unattended helper selectors where automatic rotation or cross-provider failover could occur.
 */
import {
  localAcpComboIssues,
  localAcpUnattendedTargetIssues,
  type AgyAcpConfigIssue,
  type ConfigLike,
} from "./agy-acp-references";

export const CODEX_APP_SERVER_PROVIDER_ID = "codex-app-server";
export const CODEX_APP_SERVER_ADAPTER = "codex-app-server";
export const CODEX_APP_SERVER_SIGN_IN =
  "Codex (App Server) uses isolated named CODEX_HOME profiles managed via /api/codex-app-server/accounts (`CODEX_HOME=<profile> codex login`). OpenCodex stores no API key for it.";

const LABEL = "Codex (App Server)";
const CREDENTIAL_MESSAGE =
  "The Codex (App Server) provider uses isolated named CODEX_HOME profiles: it takes no API key, key pool, account failover, or codexAccountMode setting.";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

export function isCodexAppServerProvider(name: string, provider: unknown): boolean {
  return name === CODEX_APP_SERVER_PROVIDER_ID || (isRecord(provider) && provider.adapter === CODEX_APP_SERVER_ADAPTER);
}

function codexAppServerProviders(config: ConfigLike): Array<[string, Record<string, unknown>]> {
  return isRecord(config.providers)
    ? Object.entries(config.providers).filter((entry): entry is [string, Record<string, unknown>] =>
      isRecord(entry[1]) && isCodexAppServerProvider(entry[0], entry[1]))
    : [];
}

/** Credential and pool settings a `codex-app-server` row cannot hold. */
export function codexAppServerProviderFieldIssues(config: ConfigLike): AgyAcpConfigIssue[] {
  const issues: AgyAcpConfigIssue[] = [];
  for (const [name, provider] of codexAppServerProviders(config)) {
    const at = (field: string) => ["providers", name, field];
    if (provider.apiKey !== undefined && (typeof provider.apiKey !== "string" || provider.apiKey.trim())) {
      issues.push({ path: at("apiKey"), message: CREDENTIAL_MESSAGE });
    }
    for (const field of ["apiKeyPool", "oauthAccountFailover", "anthropicAccountPool", "codexAccountMode"]) {
      if (provider[field] !== undefined) issues.push({ path: at(field), message: CREDENTIAL_MESSAGE });
    }
    if (provider.authMode !== undefined && provider.authMode !== "key") {
      issues.push({ path: at("authMode"), message: CREDENTIAL_MESSAGE });
    }
  }
  return issues;
}

/** Unattended selectors that would route automatic helpers or subagent fallbacks to `codex-app-server`. */
export function codexAppServerUnattendedTargetIssues(config: ConfigLike): AgyAcpConfigIssue[] {
  return localAcpUnattendedTargetIssues(config, isCodexAppServerProvider, LABEL);
}

/** Full structural D8 config rules for `codex-app-server`; empty when unconfigured. */
export function codexAppServerConfigIssues(config: ConfigLike): AgyAcpConfigIssue[] {
  const rows = new Set(codexAppServerProviders(config).map(([name]) => name));
  if (rows.size === 0) return [];
  return codexAppServerProviderFieldIssues(config)
    .concat(localAcpComboIssues(config, rows, LABEL), codexAppServerUnattendedTargetIssues(config));
}
