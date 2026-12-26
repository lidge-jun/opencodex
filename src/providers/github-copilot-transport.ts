import type { OcxProviderConfig } from "../types";
import {
  GITHUB_COPILOT_DEFAULT_API_BASE,
  GITHUB_COPILOT_DEFAULT_HOST,
  GITHUB_COPILOT_EDITOR_HEADERS,
  githubCopilotEndpoints,
  normalizeGithubCopilotHost,
  validateCopilotApiBaseUrl,
} from "../oauth/github-copilot";

export type OcxProviderTransport = OcxProviderConfig & {
  fetch?: typeof globalThis.fetch;
};

function hasHeaderCaseInsensitive(
  headers: Record<string, string> | undefined,
  name: string,
): boolean {
  const target = name.toLowerCase();
  return Object.keys(headers ?? {}).some(key => key.toLowerCase() === target);
}

function withoutUserOverridden(
  defaults: Readonly<Record<string, string>>,
  userHeaders: Record<string, string> | undefined,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(defaults).filter(([name]) => !hasHeaderCaseInsensitive(userHeaders, name)),
  );
}

/**
 * Copilot chat requires editor fingerprint headers. Defaults are honest OpenCodex values
 * with Copilot-Integration-Id set to the vscode-chat integration id the public client uses.
 * User-configured headers always win.
 */
export function resolveGithubCopilotTransport(
  provider: OcxProviderTransport,
  apiBaseUrl?: string,
): OcxProviderTransport {
  // Configured values stay as written (references included): the adapter that builds the
  // outbound headers resolves them once, so resolving here too would expand a value twice.
  const stableDefaults = withoutUserOverridden(GITHUB_COPILOT_EDITOR_HEADERS, provider.headers);
  const headers = {
    ...stableDefaults,
    ...(provider.headers ?? {}),
  };
  // Fail closed: the OAuth bearer only ever goes to an allowlisted GitHub Copilot origin
  // (public *.githubcopilot.com or the configured tenant's Copilot API). A legacy or crafted
  // credential without endpoints.api, or a user-edited baseUrl, must not redirect the token;
  // enterprise configuration falls back to its own tenant, never the public host.
  const configuredHost = provider.githubCopilotHost === undefined
    ? GITHUB_COPILOT_DEFAULT_HOST
    : normalizeGithubCopilotHost(provider.githubCopilotHost);
  if (provider.authMode === "oauth" && !configuredHost) {
    throw new Error("Invalid GitHub Copilot host configuration");
  }
  const effectiveHost = configuredHost ?? GITHUB_COPILOT_DEFAULT_HOST;
  const defaultBaseUrl = effectiveHost === GITHUB_COPILOT_DEFAULT_HOST
    ? GITHUB_COPILOT_DEFAULT_API_BASE
    : githubCopilotEndpoints(effectiveHost).defaultApiBase;
  const baseUrl = provider.authMode === "oauth"
    ? validateCopilotApiBaseUrl(apiBaseUrl)
      ?? validateCopilotApiBaseUrl(provider.baseUrl, effectiveHost)
      ?? defaultBaseUrl
    : apiBaseUrl?.trim() || provider.baseUrl || GITHUB_COPILOT_DEFAULT_API_BASE;
  return {
    ...provider,
    baseUrl,
    headers,
  };
}
