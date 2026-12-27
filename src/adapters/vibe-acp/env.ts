/**
 * Scoped child environment for `vibe-acp`.
 *
 * The child receives an allowlist only: the paths and locale a CLI needs, CA trust settings, proxy
 * settings for its own network calls, a private temp directory, and Mistral Vibe 3.2.9 built-in
 * tool, approval, connector, and MCP server lockdown variables (`VIBE_ENABLE_AUTO_APPROVE=false`,
 * `VIBE_DEFAULT_APPROVAL_POLICY=ask`, `VIBE_DISABLED_TOOLS=["*"]`, `VIBE_MCP_SERVERS=[]`,
 * `VIBE_ENABLE_MCP=false`, `VIBE_ENABLE_CONNECTORS=false`, `VIBE_INCLUDE_PROJECT_CONTEXT=false`).
 *
 * Mistral Vibe reads `MISTRAL_API_KEY` from its environment and prefers it in API-key mode, so a
 * key leaking in from the proxy's own environment could make a Vibe turn spend the Mistral API
 * allowance instead of the user's Vibe sign-in. No provider credential, OpenCodex variable, or
 * host `VIBE_*` lockdown override is ever inherited.
 *
 * For named profiles, `VIBE_HOME`, `VIBE_TOKEN_STORE=file`, `VIBE_TEST_DISABLE_KEYRING=1`
 * (preventing shared OS keyring OIDC and API-key bleed across accounts), and all XDG directories
 * are pinned LAST inside the isolated `0o700` profile directory.
 */
import { join } from "node:path";
import type { OcxProviderConfig } from "../../types";
import { InvalidProviderEgressError, resolveProviderEgress } from "../../lib/provider-egress";

export { InvalidProviderEgressError };

const INHERITED_KEYS = [
  "PATH", "HOME", "USERPROFILE", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "USERNAME",
  "SYSTEMROOT", "SYSTEMDRIVE", "APPDATA", "LOCALAPPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "COMSPEC", "PATHEXT",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME", "VIBE_HOME",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE",
] as const;

const PROXY_KEYS = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"] as const;
const NO_PROXY_KEYS = ["NO_PROXY", "no_proxy"] as const;
const LOOPBACK_NO_PROXY = ["127.0.0.1", "localhost", "::1"] as const;
/** Validation target only: Vibe reaches Mistral's hosts, and the noProxy match never collapses the whole child to direct. */
const EGRESS_PROBE_URL = "https://api.mistral.ai";

/** Built-in tool, approval, connector, and MCP lockdown env vars pinned on every Vibe ACP spawn (verified against mistral-vibe 3.2.9). */
export const VIBE_ACP_LOCKDOWN_ENV: Readonly<Record<string, string>> = {
  VIBE_ENABLE_AUTO_APPROVE: "false",
  VIBE_DEFAULT_APPROVAL_POLICY: "ask",
  VIBE_DISABLED_TOOLS: '["*"]',
  VIBE_MCP_SERVERS: "[]",
  VIBE_ENABLE_MCP: "false",
  VIBE_ENABLE_CONNECTORS: "false",
  VIBE_INCLUDE_PROJECT_CONTEXT: "false",
};

/** Never forwarded from host env, whatever the allowlist says. */
export function isDeniedVibeEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return upper.startsWith("MISTRAL_") || upper.startsWith("OPENCODEX_") || upper.startsWith("OCX_")
    || upper === "VIBE_AUTO_APPROVE"
    || upper === "VIBE_ENABLE_AUTO_APPROVE"
    || upper === "VIBE_DEFAULT_APPROVAL_POLICY"
    || upper === "VIBE_DISABLED_TOOLS"
    || upper === "VIBE_ENABLED_TOOLS"
    || upper === "VIBE_MCP_SERVERS"
    || upper === "VIBE_ENABLE_MCP"
    || upper === "VIBE_ENABLE_CONNECTORS"
    || upper === "VIBE_INCLUDE_PROJECT_CONTEXT"
    || upper === "VIBE_TOKEN_STORE"
    || upper === "VIBE_TEST_DISABLE_KEYRING"
    || upper === "VIBE_AUTH_MECHANISM"
    || /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)$/.test(upper);
}

function noProxyList(...values: Array<string | string[] | undefined>): string | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    for (const entry of (Array.isArray(value) ? value : value ? [value] : []).flatMap(item => item.split(","))) {
      const trimmed = entry.trim();
      if (trimmed && !seen.has(trimmed.toLowerCase())) { seen.add(trimmed.toLowerCase()); out.push(trimmed); }
    }
  }
  return out.length ? out.join(",") : undefined;
}

export interface VibeAcpEnvOptions {
  /** Private isolated profile directory for named multi-account profiles (`VIBE_HOME` + file/non-keyring store + XDG). */
  profileDir?: string;
}

export function vibeAcpEnv(
  workspace: { tmp: string },
  provider?: Pick<OcxProviderConfig, "proxy" | "noProxy">,
  hostEnv: NodeJS.ProcessEnv = process.env,
  options: VibeAcpEnvOptions = {},
): Record<string, string> {
  const route = resolveProviderEgress({ providerName: "mistral-vibe-acp", provider: { proxy: provider?.proxy }, url: EGRESS_PROBE_URL });
  if (provider?.noProxy !== undefined) {
    resolveProviderEgress({ providerName: "mistral-vibe-acp", provider: { noProxy: provider.noProxy }, url: EGRESS_PROBE_URL });
  }
  const env: Record<string, string> = {};
  const inherit = (key: string): void => {
    const value = hostEnv[key];
    if (typeof value === "string" && value.length > 0 && !isDeniedVibeEnvKey(key)) env[key] = value;
  };
  for (const key of INHERITED_KEYS) inherit(key);
  const providerNoProxy = provider?.noProxy as string | string[] | undefined;
  if (route.kind === "proxy") {
    for (const key of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"]) env[key] = route.proxyUrl;
    if (route.transport === "socks5") { env.ALL_PROXY = route.proxyUrl; env.all_proxy = route.proxyUrl; }
    const bypass = noProxyList(providerNoProxy, [...LOOPBACK_NO_PROXY]);
    if (bypass) { env.NO_PROXY = bypass; env.no_proxy = bypass; }
  } else if (route.kind === "inherit") {
    for (const key of PROXY_KEYS) inherit(key);
    const bypass = noProxyList(hostEnv.NO_PROXY, hostEnv.no_proxy, providerNoProxy);
    if (bypass) for (const key of NO_PROXY_KEYS) env[key] = bypass;
  }
  env.TMPDIR = workspace.tmp;
  env.TEMP = workspace.tmp;
  env.TMP = workspace.tmp;
  env.NO_COLOR = "1";
  // Enforce built-in tool, approval policy, connector, and MCP server lockdown on EVERY profile (including default).
  Object.assign(env, VIBE_ACP_LOCKDOWN_ENV);
  // Pin isolated profile paths and disable OS keyring lookup LAST so named profiles never share
  // either OIDC tokens or API keys with default or each other.
  if (options.profileDir) {
    env.VIBE_HOME = options.profileDir;
    env.VIBE_TOKEN_STORE = "file";
    env.VIBE_TEST_DISABLE_KEYRING = "1";
    env.XDG_CONFIG_HOME = join(options.profileDir, ".config");
    env.XDG_DATA_HOME = join(options.profileDir, ".local", "share");
    env.XDG_STATE_HOME = join(options.profileDir, ".local", "state");
    env.XDG_CACHE_HOME = join(options.profileDir, ".cache");
  }
  return env;
}
