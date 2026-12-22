/**
 * Scoped child-process environment and private config directory preparation for `cursor-agent`.
 *
 * Mirrors GOAT2 `goat2-engine-cursor/src/args.rs`:
 * - Always sets `NO_COLOR=1` so CLI text output parses without ANSI escape codes.
 * - Starts from `baseScopedEnv()` so unrelated provider credentials (`OPENAI_API_KEY`,
 *   `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `XAI_API_KEY`, `GOAT_*`, `OPENCODEX_*`, etc.) are
 *   never inherited.
 * - Explicitly allows only `CURSOR_API_KEY` and `CURSOR_AUTH_TOKEN`.
 * - When a profile home is supplied, prepares `<home>/cursor` with mode `0o700` (private NTFS ACL
 *   on Windows), refuses symlinks, and pins `CURSOR_CONFIG_DIR` last so extra env cannot redirect it.
 */
import { lstatSync, statSync } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { OcxProviderConfig } from "../../types";
import { InvalidProviderEgressError, resolveProviderEgress } from "../../lib/provider-egress";
import { resolveProviderApiKey } from "../../providers/api-key-resolve";
import { hardenSecretDirAsync, windowsSecretAclApplies } from "../../lib/windows-secret-acl";
import { baseScopedEnv } from "../coding-agent/turn";
import type { CursorTurnWorkspace } from "./process";

export const CURSOR_ALLOWED_CREDENTIAL_ENVS = ["CURSOR_API_KEY", "CURSOR_AUTH_TOKEN"] as const;
export const CURSOR_CONFIG_DIR_ENV = "CURSOR_CONFIG_DIR";

const UNRELATED_CREDENTIAL_PATTERNS = [
  /^OPENAI_/i,
  /^ANTHROPIC_/i,
  /^CLAUDE_/i,
  /^GEMINI_/i,
  /^GOOGLE_/i,
  /^XAI_/i,
  /^GROK_/i,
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
  /^GOAT_/i,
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

const CA_CERT_KEYS = [
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
] as const;

const SYSTEM_CA_FILES = [
  "/etc/ssl/certs/ca-bundle.crt",
  "/etc/ssl/certs/ca-certificates.crt",
  "/etc/pki/tls/certs/ca-bundle.crt",
  "/etc/ssl/cert.pem",
];

const LOOPBACK_NO_PROXY = ["127.0.0.1", "localhost", "::1"] as const;

export class CursorConfigDirError extends Error {}
export class CursorCredentialReferenceError extends Error {}

/**
 * Resolve a configured provider `apiKey` (literal, `$ENV` / `${ENV}` reference, or `keychain:<id>`).
 * Returns `undefined` when no key is configured (CLI-owned sign-in). Throws
 * {@link CursorCredentialReferenceError} if an explicit reference cannot be resolved so a raw
 * reference string is never passed to `cursor-agent` as `CURSOR_API_KEY`.
 */
export function resolveCursorConfiguredApiKey(rawKey: string | undefined): string | undefined {
  const trimmed = rawKey?.trim();
  if (!trimmed) return undefined;
  const resolved = resolveProviderApiKey(trimmed)?.trim();
  if (!resolved) {
    throw new CursorCredentialReferenceError(
      "Configured Cursor ACP API key reference could not be resolved. Check your OS keychain or environment variable.",
    );
  }
  return resolved;
}

function isAllowedCursorCredential(key: string): boolean {
  return key === "CURSOR_API_KEY" || key === "CURSOR_AUTH_TOKEN";
}

/** True when `key` is an unrelated provider or host identity variable that must never reach `cursor-agent`. */
export function isScrubbedCredentialKey(key: string): boolean {
  if (isAllowedCursorCredential(key)) return false;
  return UNRELATED_CREDENTIAL_PATTERNS.some(pattern => pattern.test(key));
}

function lstatSafe(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Prepare `<profileHome>/cursor` with mode `0o700` (private NTFS ACL on Windows) and refuse
 * symbolic links. Returns `undefined` when `profileHome` is absent (preserves user's own config).
 */
export async function prepareCursorConfigDir(profileHome?: string): Promise<string | undefined> {
  if (!profileHome) return undefined;
  const homeStat = lstatSafe(profileHome);
  if (homeStat?.isSymbolicLink()) {
    throw new CursorConfigDirError("Cursor's private profile home is a symbolic link.");
  }
  const dir = join(profileHome, "cursor");
  const existing = lstatSafe(dir);
  if (existing?.isSymbolicLink()) {
    throw new CursorConfigDirError("Cursor's private config folder is a symbolic link.");
  }
  if (existing && !existing.isDirectory()) {
    throw new CursorConfigDirError("Cursor's private config path is not a directory.");
  }
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const created = lstatSafe(dir);
    if (!created || created.isSymbolicLink() || !created.isDirectory()) {
      throw new CursorConfigDirError("Cursor's private config folder is a symbolic link.");
    }
    if (windowsSecretAclApplies()) {
      const acl = await hardenSecretDirAsync(dir, { required: true });
      if (!acl.ok) throw new CursorConfigDirError("Cursor's private config folder could not be secured.");
    } else {
      await chmod(dir, 0o700);
    }
    return dir;
  } catch (error) {
    if (error instanceof CursorConfigDirError) throw error;
    throw new CursorConfigDirError("Cursor's private config folder could not be created.");
  }
}

export interface CursorEnvOptions {
  hostEnv?: NodeJS.ProcessEnv;
  apiKey?: string;
  configDir?: string;
  extraEnv?: Record<string, string>;
}

/** Offline/probe scoped environment for `cursor-agent` (`--version`, `status`, `--list-models`). */
export function cursorAcpProbeEnv(
  workspace: Pick<CursorTurnWorkspace, "tmp">,
  options: CursorEnvOptions = {},
): Record<string, string> {
  const hostEnv = options.hostEnv ?? process.env;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseScopedEnv())) {
    if (!isScrubbedCredentialKey(key)) env[key] = value;
  }
  // Allow Cursor-specific credentials from host env when present.
  for (const key of CURSOR_ALLOWED_CREDENTIAL_ENVS) {
    const val = hostEnv[key]?.trim();
    if (val) env[key] = val;
  }
  if (!options.configDir) {
    const hostConfigDir = hostEnv[CURSOR_CONFIG_DIR_ENV]?.trim();
    if (hostConfigDir) env[CURSOR_CONFIG_DIR_ENV] = hostConfigDir;
  }
  if (options.extraEnv) {
    for (const [key, value] of Object.entries(options.extraEnv)) {
      if (isScrubbedCredentialKey(key)) continue;
      env[key] = value;
    }
  }
  const explicitKey = options.apiKey?.trim();
  if (explicitKey) {
    // Do not let a stray host CURSOR_AUTH_TOKEN override an explicitly configured provider API key.
    delete env.CURSOR_AUTH_TOKEN;
    env.CURSOR_API_KEY = explicitKey;
  }
  env.NO_COLOR = "1";
  env.TMPDIR = workspace.tmp;
  env.TEMP = workspace.tmp;
  env.TMP = workspace.tmp;
  // Private config dir is pinned last so instance/extra env cannot point it elsewhere.
  if (options.configDir) {
    env[CURSOR_CONFIG_DIR_ENV] = options.configDir;
  }
  return env;
}

type CaProbe = { platform: NodeJS.Platform; isFile: (path: string) => boolean };
const defaultCaProbe: CaProbe = {
  platform: process.platform,
  isFile: path => {
    try { return statSync(path).isFile(); } catch { return false; }
  },
};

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

/**
 * Networked scoped environment for `cursor-agent acp` turns and live discovery.
 * Throws {@link InvalidProviderEgressError} if `provider.proxy` or `provider.noProxy` is invalid.
 */
export function cursorAcpNetworkEnv(
  workspace: Pick<CursorTurnWorkspace, "tmp">,
  provider?: Pick<OcxProviderConfig, "proxy" | "noProxy" | "apiKey">,
  options: CursorEnvOptions = {},
  caProbe: CaProbe = defaultCaProbe,
): Record<string, string> {
  const hostEnv = options.hostEnv ?? process.env;
  const resolvedApiKey = resolveCursorConfiguredApiKey(options.apiKey ?? provider?.apiKey);
  const env = cursorAcpProbeEnv(workspace, {
    ...options,
    hostEnv,
    apiKey: resolvedApiKey,
  });

  for (const key of CA_CERT_KEYS) {
    const value = hostEnv[key]?.trim();
    if (value) env[key] = value;
  }
  if (caProbe.platform === "linux" && !env.SSL_CERT_FILE && !env.SSL_CERT_DIR) {
    const candidates = [hostEnv.NIX_SSL_CERT_FILE?.trim(), ...SYSTEM_CA_FILES];
    const cert = candidates.find(path => path && isAbsolute(path) && caProbe.isFile(path));
    if (cert) env.SSL_CERT_FILE = cert;
  }

  const route = resolveProviderEgress({
    providerName: "cursor-acp",
    provider: { proxy: provider?.proxy },
    url: "https://api2.cursor.sh",
  });
  if (provider?.noProxy !== undefined) {
    resolveProviderEgress({
      providerName: "cursor-acp",
      provider: { noProxy: provider.noProxy },
      url: "https://api2.cursor.sh",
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
