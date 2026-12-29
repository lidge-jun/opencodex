/**
 * Scoped child-process environment and private config directory preparation for `cursor-agent`. When
 * a profile home is supplied, prepares `<home>/cursor` with mode `0o700` (private NTFS ACL on
 * Windows), refuses symlinks, and pins `CURSOR_CONFIG_DIR` last so extra env cannot redirect it.
 */
import type { OcxProviderConfig } from "../../types";
import { resolveProviderApiKey } from "../../providers/api-key-resolve";
import {
  applyAcpNetworkEgress,
  buildScopedAcpEnv,
  defaultAcpCaProbe,
  InvalidProviderEgressError,
  isScrubbedAcpEnvKey,
  type AcpCaProbe,
} from "../acp-core/env";
import { AcpProfileError, ensurePrivateProfileDir } from "../acp-core/profiles";
import type { CursorTurnWorkspace } from "./process";

export const CURSOR_ALLOWED_CREDENTIAL_ENVS = ["CURSOR_API_KEY", "CURSOR_AUTH_TOKEN"] as const;
export const CURSOR_CONFIG_DIR_ENV = "CURSOR_CONFIG_DIR";

const CURSOR_EXTRA_DENIED_PATTERNS: readonly RegExp[] = [/^GOAT_/i];
const CURSOR_EXEMPT_PATTERNS: readonly RegExp[] = [/^CURSOR_/i];
const CURSOR_ALLOWED_SET = new Set<string>(CURSOR_ALLOWED_CREDENTIAL_ENVS);

export class CursorConfigDirError extends Error {}
export class CursorCredentialReferenceError extends Error {}

/**
 * Resolve a configured provider `apiKey` (literal, `$ENV` / `${ENV}` reference, or `keychain:<id>`).
 * Returns `undefined` when no key is configured (CLI-owned sign-in).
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

/** True when `key` is an unrelated provider or host identity variable that must never reach `cursor-agent`. */
export function isScrubbedCredentialKey(key: string): boolean {
  return isScrubbedAcpEnvKey(key, CURSOR_ALLOWED_SET, CURSOR_EXTRA_DENIED_PATTERNS, CURSOR_EXEMPT_PATTERNS);
}

/**
 * Prepare `<profileHome>/cursor` with mode `0o700` (private NTFS ACL on Windows) and refuse
 * symbolic links. Returns `undefined` when `profileHome` is absent (preserves user's own config).
 */
export async function prepareCursorConfigDir(profileHome?: string): Promise<string | undefined> {
  if (!profileHome) return undefined;
  try {
    return await ensurePrivateProfileDir(profileHome, "cursor", { hardenRoot: false });
  } catch (error) {
    if (error instanceof AcpProfileError) throw new CursorConfigDirError(error.message);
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
  const explicitKey = options.apiKey?.trim();
  const allowedCredentialKeys = options.configDir
    ? [...CURSOR_ALLOWED_CREDENTIAL_ENVS]
    : [...CURSOR_ALLOWED_CREDENTIAL_ENVS, CURSOR_CONFIG_DIR_ENV];
  const pinnedEnv: Record<string, string> = {};
  if (explicitKey) pinnedEnv.CURSOR_API_KEY = explicitKey;
  if (options.configDir) pinnedEnv[CURSOR_CONFIG_DIR_ENV] = options.configDir;

  const env = buildScopedAcpEnv({
    workspace,
    hostEnv,
    allowedCredentialKeys,
    extraDeniedPatterns: CURSOR_EXTRA_DENIED_PATTERNS,
    exemptPatterns: CURSOR_EXEMPT_PATTERNS,
    extraEnv: options.extraEnv,
    pinnedEnv,
  });
  if (explicitKey) {
    // Do not let a stray host CURSOR_AUTH_TOKEN override an explicitly configured provider API key.
    delete env.CURSOR_AUTH_TOKEN;
  }
  return env;
}

/** Networked scoped environment for `cursor-agent acp` turns and live discovery. */
export function cursorAcpNetworkEnv(
  workspace: Pick<CursorTurnWorkspace, "tmp">,
  provider?: Pick<OcxProviderConfig, "proxy" | "noProxy" | "apiKey">,
  options: CursorEnvOptions = {},
  caProbe: AcpCaProbe = defaultAcpCaProbe,
): Record<string, string> {
  const hostEnv = options.hostEnv ?? process.env;
  const resolvedApiKey = resolveCursorConfiguredApiKey(options.apiKey ?? provider?.apiKey);
  const base = cursorAcpProbeEnv(workspace, { ...options, hostEnv, apiKey: resolvedApiKey });
  return applyAcpNetworkEgress(base, {
    providerName: "cursor-acp",
    targetUrl: "https://api2.cursor.sh",
    provider,
    hostEnv,
    caProbe,
  });
}

export { InvalidProviderEgressError };
