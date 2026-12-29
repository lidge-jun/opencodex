/**
 * Shared scoped child-process environment and egress helper for ACP adapters. Starts from
 * `baseScopedEnv()`, scrubs unrelated provider/host credentials, forces `NO_COLOR=1` and
 * workspace-local temp directories, pins profile-isolation variables last so extra env cannot hijack
 * profile boundaries, and applies provider `proxy`/`noProxy` egress + CA trust stores.
 */
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { OcxProviderConfig } from "../../types";
import { InvalidProviderEgressError, resolveProviderEgress } from "../../lib/provider-egress";
import { baseScopedEnv } from "../coding-agent/turn";
import type { AcpTurnWorkspace } from "./process";

const DEFAULT_SCRUBBED_CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /^OPENAI_/i,
  /^ANTHROPIC_/i,
  /^CLAUDE_/i,
  /^GEMINI_/i,
  /^GOOGLE_/i,
  /^XAI_/i,
  /^GROK_/i,
  /^CURSOR_/i,
  /^DEEPSEEK_/i,
  /^OPENROUTER_/i,
  /^MISTRAL_/i,
  /^COHERE_/i,
  /^TOGETHER_/i,
  /^FIREWORKS_/i,
  /^GROQ_/i,
  /^PERPLEXITY_/i,
  /^AZURE_OPENAI_/i,
  /^AWS_/i,
  /^OPENCODEX_/i,
  /^OCX_/i,
  /^HF_TOKEN$/i,
  /^HUGGING_FACE_/i,
  /^GITHUB_TOKEN$/i,
  /^GH_TOKEN$/i,
  /^API_KEY$/i,
];

const PROXY_VALUE_KEYS = [
  "HTTP_PROXY", "http_proxy",
  "HTTPS_PROXY", "https_proxy",
  "ALL_PROXY", "all_proxy",
] as const;

const DEFAULT_CA_CERT_KEYS = [
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
] as const;

const SYSTEM_CA_FILES = [
  "/etc/ssl/certs/ca-bundle.crt",
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/cert.pem",
] as const;

const LOOPBACK_NO_PROXY = ["127.0.0.1", "localhost", "::1"] as const;

export interface AcpCaProbe {
  platform: NodeJS.Platform;
  isFile: (path: string) => boolean;
}

export const defaultAcpCaProbe: AcpCaProbe = {
  platform: process.platform,
  isFile: path => {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  },
};

export function isScrubbedAcpEnvKey(
  key: string,
  allowedKeys: ReadonlySet<string> = new Set(),
  extraDeniedPatterns: readonly RegExp[] = [],
  exemptPatterns: readonly RegExp[] = [],
): boolean {
  if (allowedKeys.has(key)) return false;
  if (extraDeniedPatterns.some(pattern => pattern.test(key))) return true;
  if (exemptPatterns.some(pattern => pattern.test(key))) return false;
  return DEFAULT_SCRUBBED_CREDENTIAL_PATTERNS.some(pattern => pattern.test(key));
}

export interface ScopedAcpEnvOptions {
  workspace: Pick<AcpTurnWorkspace, "tmp">;
  hostEnv?: NodeJS.ProcessEnv;
  /** Keys allowed to pass through from `hostEnv` or `extraEnv` despite default scrubbing. */
  allowedCredentialKeys?: readonly string[];
  /** Additional provider-specific keys to strip even if present in `baseScopedEnv()`. */
  deniedKeys?: readonly string[];
  /** Additional regexes scrubbed from base/extra env (e.g. `/^GOAT_/i`). */
  extraDeniedPatterns?: readonly RegExp[];
  /** Narrow provider-owned prefix patterns exempt from default scrubbing in base/extra env (never auto-pulled from `hostEnv`). */
  exemptPatterns?: readonly RegExp[];
  extraEnv?: Record<string, string>;
  /** Pinned last so host/extra env can never redirect profile isolation or disable auto-update. */
  pinnedEnv?: Record<string, string>;
}

/** Build an offline/probe scoped environment with scrubbed credentials and isolated temp dirs. */
export function buildScopedAcpEnv(options: ScopedAcpEnvOptions): Record<string, string> {
  const hostEnv = options.hostEnv ?? process.env;
  const allowed = new Set(options.allowedCredentialKeys ?? []);
  const denied = new Set(options.deniedKeys ?? []);
  const extraDenied = options.extraDeniedPatterns ?? [];
  const exempt = options.exemptPatterns ?? [];
  const env: Record<string, string> = {};

  const isBlocked = (key: string): boolean =>
    denied.has(key) || isScrubbedAcpEnvKey(key, allowed, extraDenied, exempt);

  for (const [key, value] of Object.entries(baseScopedEnv())) {
    if (!isBlocked(key)) env[key] = value;
  }

  for (const key of allowed) {
    if (denied.has(key)) continue;
    const val = hostEnv[key]?.trim();
    if (val) env[key] = val;
  }

  if (options.extraEnv) {
    for (const [key, value] of Object.entries(options.extraEnv)) {
      if (!isBlocked(key)) env[key] = value;
    }
  }

  env.NO_COLOR = "1";
  env.TMPDIR = options.workspace.tmp;
  env.TEMP = options.workspace.tmp;
  env.TMP = options.workspace.tmp;

  if (options.pinnedEnv) {
    for (const [key, value] of Object.entries(options.pinnedEnv)) {
      env[key] = value;
    }
  }
  return env;
}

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
    const lower = item.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(item);
  }
  return out.length ? out.join(",") : undefined;
}

export interface AcpNetworkEgressOptions {
  providerName: string;
  targetUrl: string;
  provider?: Pick<OcxProviderConfig, "proxy" | "noProxy">;
  hostEnv?: NodeJS.ProcessEnv;
  extraCaCertKeys?: readonly string[];
  caProbe?: AcpCaProbe;
}

function applyCaTrustVars(
  env: Record<string, string>,
  hostEnv: NodeJS.ProcessEnv,
  extraCaCertKeys: readonly string[] | undefined,
  caProbe: AcpCaProbe,
): void {
  for (const key of [...DEFAULT_CA_CERT_KEYS, ...(extraCaCertKeys ?? [])]) {
    const value = hostEnv[key]?.trim();
    if (value) env[key] = value;
  }
  if (caProbe.platform === "linux" && !env.SSL_CERT_FILE && !env.SSL_CERT_DIR) {
    const candidates = [hostEnv.NIX_SSL_CERT_FILE?.trim(), ...SYSTEM_CA_FILES];
    const cert = candidates.find(path => path && isAbsolute(path) && caProbe.isFile(path));
    if (cert) env.SSL_CERT_FILE = cert;
  }
}

/** Apply CA trust-store variables and validated provider `proxy`/`noProxy` egress rules to a scoped ACP environment. */
export function applyAcpNetworkEgress(
  baseEnv: Record<string, string>,
  options: AcpNetworkEgressOptions,
): Record<string, string> {
  const env = { ...baseEnv };
  const hostEnv = options.hostEnv ?? process.env;
  applyCaTrustVars(env, hostEnv, options.extraCaCertKeys, options.caProbe ?? defaultAcpCaProbe);

  const route = resolveProviderEgress({
    providerName: options.providerName,
    provider: { proxy: options.provider?.proxy },
    url: options.targetUrl,
  });
  if (options.provider?.noProxy !== undefined) {
    resolveProviderEgress({
      providerName: options.providerName,
      provider: { noProxy: options.provider.noProxy },
      url: options.targetUrl,
    });
  }
  const providerNoProxy = parseNoProxyEntries(options.provider?.noProxy);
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
