/**
 * Scoped child-process environment for Antigravity CLI (`agy`) subprocesses.
 *
 * `agy --version` runs offline with only the base scoped allowlist and turn temp directory.
 * Networked `agy acp --sandbox` subprocesses (turns and live model discovery) additionally inherit
 * explicit proxy and custom CA trust variables — or apply the provider row's own `proxy`/`noProxy`
 * override — while still excluding OpenCodex credentials, API keys and unrelated shell state.
 */
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { OcxProviderConfig } from "../../types";
import { InvalidProviderEgressError, resolveProviderEgress } from "../../lib/provider-egress";
import { baseScopedEnv } from "../coding-agent/turn";
import type { TurnWorkspace } from "./process";

const DENIED_KEYS = ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION", "GOOGLE_CLOUD_QUOTA_PROJECT", "GOOGLE_GENAI_USE_VERTEXAI", "GCLOUD_PROJECT", "CLOUDSDK_CORE_PROJECT", "AGY_ACP_CCPA_PROJECT", "AGY_ACP_ENABLE_OAUTH", "AGY_ACP_FORCE_FILE_STORAGE", "ANTIGRAVITY_HARNESS_PATH", "BROWSER", "ELECTRON_RUN_AS_NODE", "CHROME_CRASHPAD_PIPE_NAME"] as const;
const SYSTEM_CA_FILES = ["/etc/ssl/certs/ca-bundle.crt", "/etc/ssl/certs/ca-certificates.crt", "/etc/pki/tls/certs/ca-bundle.crt", "/etc/ssl/cert.pem"];
type CaProbe = { platform: NodeJS.Platform; isFile: (path: string) => boolean };
const defaultCaProbe: CaProbe = { platform: process.platform, isFile: path => { try { return statSync(path).isFile(); } catch { return false; } } };

const PROXY_VALUE_KEYS = [
  "HTTP_PROXY", "http_proxy",
  "HTTPS_PROXY", "https_proxy",
  "ALL_PROXY", "all_proxy",
] as const;

const CA_CERT_KEYS = [
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "AGY_CA_CERT",
] as const;

const LOOPBACK_NO_PROXY = ["127.0.0.1", "localhost", "::1"] as const;

function parseNoProxyEntries(raw: string | string[] | undefined): string[] {
  if (raw === undefined) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list.flatMap(entry => entry.split(",")).map(entry => entry.trim()).filter(Boolean);
}

function mergeNoProxy(existing: string | undefined, extra: readonly string[], includeLoopback: boolean): string | undefined {
  const combined = [
    ...(existing ? existing.split(",") : []),
    ...extra,
    ...(includeLoopback ? LOOPBACK_NO_PROXY : []),
  ].map(entry => entry.trim()).filter(Boolean);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of combined) {
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out.length ? out.join(",") : undefined;
}

/** Minimal offline environment for `agy --version`: no proxy, CA, or host credentials. */
export function agyAcpProbeEnv(
  workspace: Pick<TurnWorkspace, "tmp">,
  _hostEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = { ...baseScopedEnv(), NO_COLOR: "1", TMPDIR: workspace.tmp, TEMP: workspace.tmp, TMP: workspace.tmp, AGY_CLI_DISABLE_AUTO_UPDATE: "1" };
  for (const key of DENIED_KEYS) delete env[key];
  return env;
}

/**
 * Scoped environment for networked `agy acp` subprocesses.
 * Throws {@link InvalidProviderEgressError} if `provider.proxy` or `provider.noProxy` is malformed.
 */
export function agyAcpNetworkEnv(
  workspace: Pick<TurnWorkspace, "tmp">,
  provider?: Pick<OcxProviderConfig, "proxy" | "noProxy">,
  hostEnv: NodeJS.ProcessEnv = process.env,
  caProbe: CaProbe = defaultCaProbe,
): Record<string, string> {
  const env = agyAcpProbeEnv(workspace, hostEnv);
  for (const key of CA_CERT_KEYS) {
    const value = hostEnv[key]?.trim();
    if (value) env[key] = value;
  }

  // Version checks are offline; trust-store discovery is only needed for networked children.
  if (caProbe.platform === "linux" && !env.SSL_CERT_FILE && !env.SSL_CERT_DIR) {
    const candidates = [hostEnv.NIX_SSL_CERT_FILE?.trim(), ...SYSTEM_CA_FILES];
    const cert = candidates.find(path => path && isAbsolute(path) && caProbe.isFile(path));
    if (cert) env.SSL_CERT_FILE = cert;
  }

  // Validate `proxy` and `noProxy` through the shared egress authority without collapsing the whole
  // multi-host CLI process to direct on a single-URL match.
  const route = resolveProviderEgress({
    providerName: "antigravity-acp",
    provider: { proxy: provider?.proxy },
    url: "https://antigravity.google",
  });
  if (provider?.noProxy !== undefined) {
    resolveProviderEgress({
      providerName: "antigravity-acp",
      provider: { noProxy: provider.noProxy },
      url: "https://antigravity.google",
    });
  }
  const providerNoProxy = parseNoProxyEntries(provider?.noProxy);

  if (route.kind === "direct") return env;

  if (route.kind === "proxy") {
    env.HTTP_PROXY = route.proxyUrl;
    env.http_proxy = route.proxyUrl;
    env.HTTPS_PROXY = route.proxyUrl;
    env.https_proxy = route.proxyUrl;
    if (route.transport === "socks5") {
      env.ALL_PROXY = route.proxyUrl;
      env.all_proxy = route.proxyUrl;
    }
    const bypass = mergeNoProxy(undefined, providerNoProxy, true);
    if (bypass) {
      env.NO_PROXY = bypass;
      env.no_proxy = bypass;
    }
    return env;
  }

  let hasProxy = false;
  for (const key of PROXY_VALUE_KEYS) {
    const value = hostEnv[key]?.trim();
    if (value) {
      env[key] = value;
      hasProxy = true;
    }
  }
  const hostNoProxyUpper = hostEnv.NO_PROXY?.trim();
  const hostNoProxyLower = hostEnv.no_proxy?.trim();
  const mergedNoProxy = mergeNoProxy(hostNoProxyUpper || hostNoProxyLower, providerNoProxy, hasProxy);
  if (mergedNoProxy) {
    env.NO_PROXY = mergedNoProxy;
    if (hostNoProxyLower) env.no_proxy = mergedNoProxy;
  }
  return env;
}

export { InvalidProviderEgressError };
