/**
 * Host and endpoint resolution for GitHub Copilot.
 *
 * Public github.com accounts keep the original endpoints. GitHub Enterprise Cloud
 * data-residency tenants use a single-label `<tenant>.ghe.com` host: sign-in stays on
 * that host, account and token APIs move to `api.<host>`, and inference is restricted
 * to the tenant's `copilot-api.<host>` (or `copilot-proxy.<host>`) origin.
 */
export const GITHUB_COPILOT_DEFAULT_HOST = "github.com";
export const GITHUB_COPILOT_DEFAULT_API_BASE = "https://api.githubcopilot.com";

const GHE_TENANT_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com$/;
const COPILOT_TENANT_INFERENCE_HOST = /^copilot-(?:api|proxy)\.([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.ghe\.com$/;
const PUBLIC_COPILOT_API_HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+githubcopilot\.com$/;

export interface GithubCopilotEndpoints {
  readonly host: string;
  readonly enterprise: boolean;
  readonly signInOrigin: string;
  readonly deviceCodeUrl: string;
  readonly accessTokenUrl: string;
  readonly apiOrigin: string;
  readonly copilotTokenUrl: string;
  readonly userUrl: string;
  readonly defaultApiBase: string;
}

/** Normalize a configured host, accepting only github.com or a bare `<tenant>.ghe.com` hostname. */
export function normalizeGithubCopilotHost(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const host = raw.trim().toLowerCase();
  if (!host) return undefined;
  if (host === GITHUB_COPILOT_DEFAULT_HOST) return host;
  return GHE_TENANT_HOST.test(host) ? host : undefined;
}

export function githubCopilotHostConfigError(value: unknown): string | null {
  if (value === undefined) return null;
  return normalizeGithubCopilotHost(value)
    ? null
    : "githubCopilotHost must be github.com or a single-subdomain <tenant>.ghe.com hostname";
}

/** Resolve the endpoints for a validated Copilot host; invalid hosts throw. */
export function githubCopilotEndpoints(hostInput: unknown = GITHUB_COPILOT_DEFAULT_HOST): GithubCopilotEndpoints {
  const host = normalizeGithubCopilotHost(hostInput ?? GITHUB_COPILOT_DEFAULT_HOST);
  if (!host) throw new Error("Invalid GitHub Copilot host configuration");
  if (host === GITHUB_COPILOT_DEFAULT_HOST) {
    return {
      host,
      enterprise: false,
      signInOrigin: "https://github.com",
      deviceCodeUrl: "https://github.com/login/device/code",
      accessTokenUrl: "https://github.com/login/oauth/access_token",
      apiOrigin: "https://api.github.com",
      copilotTokenUrl: "https://api.github.com/copilot_internal/v2/token",
      userUrl: "https://api.github.com/user",
      defaultApiBase: GITHUB_COPILOT_DEFAULT_API_BASE,
    };
  }
  const apiOrigin = `https://api.${host}`;
  const defaultApiBase = `https://copilot-api.${host}`;
  return {
    host,
    enterprise: true,
    signInOrigin: `https://${host}`,
    deviceCodeUrl: `https://${host}/login/device/code`,
    accessTokenUrl: `https://${host}/login/oauth/access_token`,
    apiOrigin,
    copilotTokenUrl: `${apiOrigin}/copilot_internal/v2/token`,
    userUrl: `${apiOrigin}/user`,
    defaultApiBase,
  };
}

/** Derive the sign-in/credential host reported by an allowlisted inference origin. */
export function githubCopilotHostFromApiBase(raw: string | undefined | null): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(String(raw).trim());
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return undefined;
    if (parsed.port && parsed.port !== "443") return undefined;
    const host = parsed.hostname.toLowerCase();
    if (PUBLIC_COPILOT_API_HOST.test(host)) return GITHUB_COPILOT_DEFAULT_HOST;
    const tenant = COPILOT_TENANT_INFERENCE_HOST.exec(host)?.[1];
    return tenant ? normalizeGithubCopilotHost(`${tenant}.ghe.com`) : undefined;
  } catch {
    return undefined;
  }
}

/** Host associated with a stored credential; legacy credentials without a host default to github.com. */
export function githubCopilotCredentialHost(credential: {
  githubCopilotHost?: string;
  apiBaseUrl?: string;
} | null | undefined): string {
  if (credential?.githubCopilotHost !== undefined) {
    const explicit = normalizeGithubCopilotHost(credential.githubCopilotHost);
    if (!explicit) throw new Error("Invalid GitHub Copilot host configuration");
    return explicit;
  }
  return githubCopilotHostFromApiBase(credential?.apiBaseUrl) ?? GITHUB_COPILOT_DEFAULT_HOST;
}

/**
 * Tight allowlist for Copilot API hosts from token `endpoints.api`.
 * Rejects IPs, localhost, non-HTTPS, userinfo, and non-default ports. When `host` is
 * supplied, the origin must belong to that host's tenant; otherwise any GitHub-owned
 * Copilot origin (public or a tenant inference host) is accepted.
 */
export function validateCopilotApiBaseUrl(
  raw: string | undefined | null,
  hostInput?: string,
): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = String(raw).trim();
  if (!trimmed) return undefined;
  let expectedHost: string | undefined;
  if (hostInput !== undefined) {
    expectedHost = normalizeGithubCopilotHost(hostInput);
    if (!expectedHost) return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") return undefined;
  if (parsed.username || parsed.password) return undefined;
  if (parsed.port && parsed.port !== "443") return undefined;
  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".localhost")) {
    return undefined;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":")) return undefined;
  if (expectedHost === GITHUB_COPILOT_DEFAULT_HOST) {
    if (!PUBLIC_COPILOT_API_HOST.test(host)) return undefined;
  } else if (expectedHost !== undefined) {
    if (host !== `copilot-api.${expectedHost}` && host !== `copilot-proxy.${expectedHost}`) return undefined;
  } else if (
    !PUBLIC_COPILOT_API_HOST.test(host)
    && !COPILOT_TENANT_INFERENCE_HOST.test(host)
  ) {
    return undefined;
  }
  // Normalize to origin only (no path/query from the network).
  return `https://${host}`;
}

/**
 * Resolve a returned inference origin. Public github.com keeps the historical canonical
 * fallback; an enterprise host never falls back to the public host, and an explicit
 * endpoint outside the configured tenant is rejected.
 */
export function resolveCopilotApiBaseUrl(raw: string | undefined | null, hostInput?: string): string {
  if (hostInput === undefined) {
    return validateCopilotApiBaseUrl(raw) ?? GITHUB_COPILOT_DEFAULT_API_BASE;
  }
  const host = normalizeGithubCopilotHost(hostInput);
  if (!host) throw new Error("Invalid GitHub Copilot host configuration");
  const validated = validateCopilotApiBaseUrl(raw, host);
  if (validated) return validated;
  const endpoints = githubCopilotEndpoints(host);
  if (host === GITHUB_COPILOT_DEFAULT_HOST) return endpoints.defaultApiBase;
  const hasRaw = raw !== undefined && raw !== null && String(raw).trim() !== "";
  if (!hasRaw) return endpoints.defaultApiBase;
  throw new Error("GitHub Copilot returned an inference endpoint outside the configured enterprise host");
}

/** Resolve the stored credential's origin against its own recorded host. */
export function resolveCopilotCredentialApiBaseUrl(credential: {
  githubCopilotHost?: string;
  apiBaseUrl?: string;
} | null | undefined): string | undefined {
  if (!credential) return undefined;
  if (credential.githubCopilotHost !== undefined && !normalizeGithubCopilotHost(credential.githubCopilotHost)) {
    return undefined;
  }
  const host = githubCopilotCredentialHost(credential);
  return validateCopilotApiBaseUrl(credential.apiBaseUrl, host)
    ?? githubCopilotEndpoints(host).defaultApiBase;
}
