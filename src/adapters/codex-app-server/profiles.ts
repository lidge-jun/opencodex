/**
 * Multi-`CODEX_HOME` profile manager for the separate `codex-app-server` provider adapter.
 *
 * Every named profile lives in its own private directory under
 * `<configDir>/codex-app-server-profiles/<name>` and sets both `CODEX_HOME` and
 * `CODEX_SQLITE_HOME` to that directory. Default `~/.codex` and OpenCodex's `openai-codex`
 * OAuth store (`auth.json`) are never read, mutated, or overlapped.
 *
 * Codex owns `auth.json` inside each profile directory; this module inspects it read-only to
 * classify SIWC (`chatgpt`) vs API-key profiles for D8 policy enforcement and never writes it.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { withConfigMutationLockSync } from "../../config/mutation-lock";
import { getConfigDir } from "../../config/paths";
import { InvalidProviderEgressError, resolveProviderEgress } from "../../lib/provider-egress";
import { hardenSecretDirAsync, windowsSecretAclApplies } from "../../lib/windows-secret-acl";
import type { OcxProviderConfig } from "../../types";
import {
  deleteProfileMetadataUnlocked,
  normalizeOptionalProfileLabel,
  readProfileMetadataMap,
  updateProfileMetadataEntry,
  type ProfileMetadataEntry,
} from "../acp-core/profile-metadata";

export { InvalidProviderEgressError };

export const CODEX_APP_SERVER_PROFILES_DIR = "codex-app-server-profiles";
const SELECTED_PROFILE_FILE = "codex-app-server-selected-profile";
const PROFILE_METADATA_FILE = "codex-app-server-profile-meta.json";
const MAX_AUTH_FILE_BYTES = 1024 * 1024;
const EGRESS_PROBE_URL = "https://api.openai.com";

export type CodexAppServerProfileAuthKind = "siwc" | "api_key" | "none" | "unknown";

export interface CodexAppServerProfile {
  readonly name: string;
  readonly codexHome: string;
  readonly authKind: CodexAppServerProfileAuthKind;
}

export type CodexAppServerProfileMetadata = ProfileMetadataEntry;

export interface ProfileStoreOptions {
  configDir?: string;
  profilesRoot?: string;
  defaultCodexHome?: string;
  hostCodexHome?: string;
  platform?: NodeJS.Platform;
}

const PROFILE_SLUG_RE = /^[a-z][a-z0-9-]{0,31}$/;

/** Strict lowercase slug; `"default"` is reserved so named profiles never alias `~/.codex`. */
export function validCodexAppServerProfileName(name: string): boolean {
  return PROFILE_SLUG_RE.test(name) && name !== "default";
}

export function resolveProfilesRoot(configDir = getConfigDir()): string {
  return join(configDir, CODEX_APP_SERVER_PROFILES_DIR);
}

function canonicalOrResolved(targetPath: string): string {
  const abs = resolve(targetPath);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function isSameOrInside(candidate: string, parent: string): boolean {
  const rel = relative(parent, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function protectedCodexHomePaths(options: ProfileStoreOptions): string[] {
  const paths: string[] = [];
  if (options.defaultCodexHome) {
    paths.push(resolve(options.defaultCodexHome));
  } else {
    paths.push(join(homedir(), ".codex"));
    const envCodexHome = process.env.CODEX_HOME?.trim();
    if (envCodexHome && isAbsolute(envCodexHome)) {
      paths.push(resolve(envCodexHome));
    }
  }
  if (options.hostCodexHome?.trim()) {
    paths.push(resolve(options.hostCodexHome.trim()));
  }
  return paths;
}

function assertIsolatedFromDefaultCodexHome(candidatePath: string, options: ProfileStoreOptions): void {
  const candidateReal = canonicalOrResolved(candidatePath);
  for (const protectedPath of protectedCodexHomePaths(options)) {
    const defaultReal = canonicalOrResolved(protectedPath);
    if (isSameOrInside(candidateReal, defaultReal) || isSameOrInside(defaultReal, candidateReal)) {
      throw new Error("Codex App Server profiles must remain isolated from default ~/.codex.");
    }
  }
}

function assertPrivateDirectory(dir: string, platform: NodeJS.Platform = process.platform): void {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) throw new Error("Codex App Server profile directory does not exist.");
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("Codex App Server profile directory must be a private directory, not a symlink.");
  }
  if (platform !== "win32") {
    const uid = process.getuid?.();
    if (uid !== undefined && stat.uid !== uid) {
      throw new Error("Codex App Server profile directory must be owned by the current user.");
    }
    if ((stat.mode & 0o077) !== 0) {
      throw new Error("Codex App Server profile directory must be private (mode 0700).");
    }
  }
}

function resolveRootPath(options: ProfileStoreOptions): string {
  const configDir = options.configDir ?? getConfigDir();
  return resolve(options.profilesRoot ?? resolveProfilesRoot(configDir));
}

/**
 * Inspect `<codexHome>/auth.json` read-only to classify SIWC vs API key vs missing auth.
 * Never creates, rewrites, or logs any credential contents.
 */
export function readProfileAuthKind(codexHome: string): CodexAppServerProfileAuthKind {
  const authPath = join(codexHome, "auth.json");
  const stat = lstatSync(authPath, { throwIfNoEntry: false });
  if (!stat) return "none";
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0 || stat.size > MAX_AUTH_FILE_BYTES) {
    return "unknown";
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(authPath, "utf8"));
  } catch {
    return "unknown";
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "unknown";
  const record = parsed as Record<string, unknown>;
  const authMode = typeof record.auth_mode === "string" ? record.auth_mode.trim().toLowerCase() : "";
  const tokens = record.tokens && typeof record.tokens === "object" && !Array.isArray(record.tokens)
    ? record.tokens as Record<string, unknown>
    : undefined;
  const hasChatGptTokens = Boolean(
    tokens
    && ((typeof tokens.access_token === "string" && tokens.access_token.length > 0)
      || (typeof tokens.refresh_token === "string" && tokens.refresh_token.length > 0)
      || (typeof tokens.id_token === "string" && tokens.id_token.length > 0)),
  );
  if (authMode === "chatgpt" || authMode === "chatgptauthtokens" || authMode === "siwc" || hasChatGptTokens) {
    return "siwc";
  }
  const hasApiKey = typeof record.OPENAI_API_KEY === "string" && record.OPENAI_API_KEY.trim().length > 0;
  if (authMode === "apikey" || authMode === "api_key" || hasApiKey) {
    return "api_key";
  }
  return "unknown";
}

/** Create or validate a private isolated `CODEX_HOME` directory for a named profile. */
export async function ensureCodexAppServerProfile(
  name: string,
  options: ProfileStoreOptions = {},
): Promise<CodexAppServerProfile> {
  if (!validCodexAppServerProfileName(name)) {
    throw new Error("Invalid Codex App Server profile name.");
  }
  const platform = options.platform ?? process.platform;
  const root = resolveRootPath(options);
  assertIsolatedFromDefaultCodexHome(root, options);

  if (!lstatSync(root, { throwIfNoEntry: false })) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (platform !== "win32") chmodSync(root, 0o700);
    else if (windowsSecretAclApplies()) {
      const acl = await hardenSecretDirAsync(root, { required: true });
      if (!acl.ok) throw new Error("Could not harden Codex App Server profiles root ACL.");
    }
  }
  assertPrivateDirectory(root, platform);

  const codexHome = join(root, name);
  assertIsolatedFromDefaultCodexHome(codexHome, options);

  const existed = Boolean(lstatSync(codexHome, { throwIfNoEntry: false }));
  if (!existed) {
    mkdirSync(codexHome, { mode: 0o700 });
    if (platform !== "win32") chmodSync(codexHome, 0o700);
    else if (windowsSecretAclApplies()) {
      const acl = await hardenSecretDirAsync(codexHome, { required: true });
      if (!acl.ok) throw new Error("Could not harden Codex App Server profile directory ACL.");
    }
  }
  assertPrivateDirectory(codexHome, platform);
  assertIsolatedFromDefaultCodexHome(codexHome, options);

  if (!existed) {
    const configDir = options.configDir ?? getConfigDir();
    withConfigMutationLockSync(() => {
      deleteProfileMetadataUnlocked(PROFILE_METADATA_FILE, name, configDir);
    }, configDir);
  }

  return { name, codexHome, authKind: readProfileAuthKind(codexHome) };
}

export interface CodexAppServerProfileIdentity {
  readonly codexHome: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly birthtimeNs: bigint;
}

/** Capture directory identity `(dev, ino, birthtimeNs)` so async probes never write stale identity back. */
export function readCodexAppServerProfileIdentity(codexHome: string): CodexAppServerProfileIdentity | undefined {
  const stat = lstatSync(codexHome, { bigint: true, throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return undefined;
  return { codexHome, dev: stat.dev, ino: stat.ino, birthtimeNs: stat.birthtimeNs };
}

/** Resolve an existing private profile without creating it; throws on missing/invalid/symlinked paths. */
export function getCodexAppServerProfile(
  name: string,
  options: ProfileStoreOptions = {},
): CodexAppServerProfile {
  if (!validCodexAppServerProfileName(name)) {
    throw new Error("Invalid Codex App Server profile name.");
  }
  const platform = options.platform ?? process.platform;
  const root = resolveRootPath(options);
  assertIsolatedFromDefaultCodexHome(root, options);
  assertPrivateDirectory(root, platform);

  const codexHome = join(root, name);
  assertIsolatedFromDefaultCodexHome(codexHome, options);
  assertPrivateDirectory(codexHome, platform);
  return { name, codexHome, authKind: readProfileAuthKind(codexHome) };
}

/** List all valid private named profiles in deterministic lexical order. */
export function listCodexAppServerProfiles(options: ProfileStoreOptions = {}): CodexAppServerProfile[] {
  const platform = options.platform ?? process.platform;
  const root = resolveRootPath(options);
  assertIsolatedFromDefaultCodexHome(root, options);
  if (!lstatSync(root, { throwIfNoEntry: false })) return [];
  assertPrivateDirectory(root, platform);

  const profiles: CodexAppServerProfile[] = [];
  for (const entry of readdirSync(root).sort()) {
    if (!validCodexAppServerProfileName(entry)) continue;
    const codexHome = join(root, entry);
    try {
      assertIsolatedFromDefaultCodexHome(codexHome, options);
      assertPrivateDirectory(codexHome, platform);
      profiles.push({ name: entry, codexHome, authKind: readProfileAuthKind(codexHome) });
    } catch {
      // Skip non-private or malformed entries when enumerating.
    }
  }
  return profiles;
}

function writeSelectedProfileAtomic(name: string | undefined, configDir: string): void {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const target = join(configDir, SELECTED_PROFILE_FILE);
  if (!name) {
    rmSync(target, { force: true });
    return;
  }
  const temp = `${target}.${randomUUID()}`;
  try {
    writeFileSync(temp, `${name}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Read the explicitly selected manual profile name, or undefined when none is selected. */
export function getSelectedCodexAppServerProfile(
  options: Pick<ProfileStoreOptions, "configDir"> = {},
): string | undefined {
  const configDir = options.configDir ?? getConfigDir();
  try {
    const raw = readFileSync(join(configDir, SELECTED_PROFILE_FILE), "utf8").trim();
    if (!raw) return undefined;
    if (!validCodexAppServerProfileName(raw)) {
      throw new Error("Invalid persisted Codex App Server profile selection.");
    }
    return raw;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw error;
  }
}

/** Persist an explicit manual profile selection after verifying the profile exists and is private. */
export function selectCodexAppServerProfile(name: string, options: ProfileStoreOptions = {}): CodexAppServerProfile {
  if (!validCodexAppServerProfileName(name)) {
    throw new Error("Invalid Codex App Server profile name.");
  }
  const configDir = options.configDir ?? getConfigDir();
  return withConfigMutationLockSync(() => {
    let profile: CodexAppServerProfile;
    try {
      profile = getCodexAppServerProfile(name, options);
    } catch {
      throw new Error(`Unknown or invalid Codex App Server profile: ${name}`);
    }
    writeSelectedProfileAtomic(profile.name, configDir);
    return profile;
  }, configDir);
}

/** Safely detach and remove a named profile directory, clearing selection if it was active. */
export function removeCodexAppServerProfile(name: string, options: ProfileStoreOptions = {}): void {
  if (!validCodexAppServerProfileName(name)) {
    throw new Error("Invalid Codex App Server profile name.");
  }
  const configDir = options.configDir ?? getConfigDir();
  const platform = options.platform ?? process.platform;
  const root = resolveRootPath(options);
  assertIsolatedFromDefaultCodexHome(root, options);

  withConfigMutationLockSync(() => {
    const readSelectedSafe = (): string | undefined => {
      try {
        return getSelectedCodexAppServerProfile({ configDir });
      } catch {
        // Recover from a corrupt selection file by clearing it on removal.
        writeSelectedProfileAtomic(undefined, configDir);
        return undefined;
      }
    };
    const rootStat = lstatSync(root, { throwIfNoEntry: false });
    if (!rootStat) {
      if (readSelectedSafe() === name) writeSelectedProfileAtomic(undefined, configDir);
      deleteProfileMetadataUnlocked(PROFILE_METADATA_FILE, name, configDir);
      return;
    }
    assertPrivateDirectory(root, platform);
    const dir = join(root, name);
    assertIsolatedFromDefaultCodexHome(dir, options);
    if (!lstatSync(dir, { throwIfNoEntry: false })) {
      if (readSelectedSafe() === name) writeSelectedProfileAtomic(undefined, configDir);
      deleteProfileMetadataUnlocked(PROFILE_METADATA_FILE, name, configDir);
      return;
    }
    assertPrivateDirectory(dir, platform);

    const retired = join(root, `.removing-${name}-${randomUUID().slice(0, 8)}`);
    const wasSelected = readSelectedSafe() === name;
    if (wasSelected) writeSelectedProfileAtomic(undefined, configDir);
    try {
      renameSync(dir, retired);
    } catch (error) {
      if (wasSelected) writeSelectedProfileAtomic(name, configDir);
      throw error;
    }
    try {
      deleteProfileMetadataUnlocked(PROFILE_METADATA_FILE, name, configDir);
    } finally {
      rmSync(retired, { recursive: true, force: true });
    }
  }, configDir);
}

/** Read all persisted optional labels and observed `account/read` metadata keyed by profile slug. */
export function readCodexAppServerProfileMetadata(
  options: Pick<ProfileStoreOptions, "configDir"> = {},
): Record<string, CodexAppServerProfileMetadata> {
  return readProfileMetadataMap(PROFILE_METADATA_FILE, options.configDir ?? getConfigDir());
}

/** Set or clear an optional user-facing display label (D18) for a named profile. */
export function setCodexAppServerProfileLabel(
  name: string,
  label: unknown,
  options: ProfileStoreOptions = {},
): CodexAppServerProfileMetadata | undefined {
  if (!validCodexAppServerProfileName(name)) {
    throw new Error("Invalid Codex App Server profile name.");
  }
  const normalized = normalizeOptionalProfileLabel(label);
  const configDir = options.configDir ?? getConfigDir();
  getCodexAppServerProfile(name, options);
  return updateProfileMetadataEntry(PROFILE_METADATA_FILE, name, current => {
    const next: ProfileMetadataEntry = { ...(current ?? {}) };
    if (normalized) next.label = normalized;
    else delete next.label;
    return Object.keys(next).length > 0 ? next : undefined;
  }, configDir);
}

/**
 * Record (or clear) real email / planType observed from official `account/read` for a named profile.
 * When `expectedIdentity` is provided, verifies under the config mutation lock that the profile
 * directory still exists with the same `(dev, ino)` so a probe racing profile removal/recreation
 * can never write an old account's email back onto a fresh profile.
 */
export function recordCodexAppServerProfileAccountInfo(
  name: string,
  info: {
    email?: string;
    planType?: string;
    observedAtMs?: number;
    clearIdentity?: boolean;
    expectedIdentity: CodexAppServerProfileIdentity | undefined;
  },
  options: Pick<ProfileStoreOptions, "configDir"> = {},
): CodexAppServerProfileMetadata | undefined {
  if (!validCodexAppServerProfileName(name)) return undefined;
  const configDir = options.configDir ?? getConfigDir();
  if (!info.expectedIdentity) return readCodexAppServerProfileMetadata({ configDir })[name];
  const expected = info.expectedIdentity;
  const email = typeof info.email === "string" && info.email.trim() ? info.email.trim() : undefined;
  const planType = typeof info.planType === "string" && info.planType.trim() ? info.planType.trim() : undefined;
  if (!info.clearIdentity && !email && !planType) return readCodexAppServerProfileMetadata({ configDir })[name];
  return updateProfileMetadataEntry(PROFILE_METADATA_FILE, name, current => {
    const live = readCodexAppServerProfileIdentity(expected.codexHome);
    if (
      !live
      || live.dev !== expected.dev
      || live.ino !== expected.ino
      || live.birthtimeNs !== expected.birthtimeNs
    ) {
      return current;
    }
    const next: ProfileMetadataEntry = { ...(current ?? {}) };
    if (info.clearIdentity) {
      delete next.email;
      delete next.planType;
      delete next.emailObservedAtMs;
      return Object.keys(next).length > 0 ? next : undefined;
    }
    if (email) {
      next.email = email;
      next.emailObservedAtMs = Math.floor(info.observedAtMs ?? Date.now());
    }
    if (planType) next.planType = planType;
    return Object.keys(next).length > 0 ? next : undefined;
  }, configDir);
}

const INHERITED_ENV_KEYS = [
  "PATH", "HOME", "USERPROFILE", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "USERNAME",
  "SYSTEMROOT", "SYSTEMDRIVE", "APPDATA", "LOCALAPPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "COMSPEC", "PATHEXT",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE",
] as const;

const PROXY_ENV_KEYS = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"] as const;
const NO_PROXY_ENV_KEYS = ["NO_PROXY", "no_proxy"] as const;
const LOOPBACK_NO_PROXY = ["127.0.0.1", "localhost", "::1"] as const;

/** Host variables that must never leak into a `codex app-server` child environment. */
export function isDeniedCodexAppServerEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return upper.startsWith("OPENAI_")
    || upper.startsWith("CODEX_")
    || upper.startsWith("ANTHROPIC_")
    || upper.startsWith("GEMINI_")
    || upper.startsWith("XAI_")
    || upper.startsWith("MISTRAL_")
    || upper.startsWith("OPENCODEX_")
    || upper.startsWith("OCX_")
    || /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)$/.test(upper);
}

function mergeNoProxy(...values: Array<string | string[] | undefined>): string | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const entries = Array.isArray(value) ? value : value ? [value] : [];
    for (const part of entries.flatMap(item => item.split(","))) {
      const trimmed = part.trim();
      if (trimmed && !seen.has(trimmed.toLowerCase())) {
        seen.add(trimmed.toLowerCase());
        out.push(trimmed);
      }
    }
  }
  return out.length > 0 ? out.join(",") : undefined;
}

/**
 * Build a strictly scoped environment for a `codex app-server` child pinned to `profile.codexHome`.
 * Host API keys, proxy-loop URLs, and OpenCodex variables are stripped; `CODEX_HOME` and
 * `CODEX_SQLITE_HOME` are pinned last to the isolated profile directory.
 */
export function buildCodexAppServerEnv(
  profile: Pick<CodexAppServerProfile, "codexHome">,
  workspace: { tmp: string },
  provider?: Pick<OcxProviderConfig, "proxy" | "noProxy">,
  hostEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const route = resolveProviderEgress({
    providerName: "codex-app-server",
    provider: { proxy: provider?.proxy },
    url: EGRESS_PROBE_URL,
  });
  if (provider?.noProxy !== undefined) {
    resolveProviderEgress({
      providerName: "codex-app-server",
      provider: { noProxy: provider.noProxy },
      url: EGRESS_PROBE_URL,
    });
  }

  const env: Record<string, string> = {};
  const inherit = (key: string): void => {
    const value = hostEnv[key];
    if (typeof value === "string" && value.length > 0 && !isDeniedCodexAppServerEnvKey(key)) {
      env[key] = value;
    }
  };

  for (const key of INHERITED_ENV_KEYS) inherit(key);

  const providerNoProxy = provider?.noProxy as string | string[] | undefined;
  if (route.kind === "proxy") {
    for (const key of ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"]) {
      env[key] = route.proxyUrl;
    }
    if (route.transport === "socks5") {
      env.ALL_PROXY = route.proxyUrl;
      env.all_proxy = route.proxyUrl;
    }
    const bypass = mergeNoProxy(providerNoProxy, [...LOOPBACK_NO_PROXY]);
    if (bypass) {
      env.NO_PROXY = bypass;
      env.no_proxy = bypass;
    }
  } else if (route.kind === "inherit") {
    for (const key of PROXY_ENV_KEYS) inherit(key);
    const bypass = mergeNoProxy(hostEnv.NO_PROXY, hostEnv.no_proxy, providerNoProxy);
    if (bypass) {
      for (const key of NO_PROXY_ENV_KEYS) env[key] = bypass;
    }
  }

  env.TMPDIR = workspace.tmp;
  env.TEMP = workspace.tmp;
  env.TMP = workspace.tmp;
  env.NO_COLOR = "1";
  // Prevent an installed OpenCodex `codex` autostart shim from re-injecting proxy tokens or looping.
  env.OCX_SHIM_BYPASS = "1";
  // Pin isolated CODEX_HOME and CODEX_SQLITE_HOME last so nothing overrides profile isolation.
  env.CODEX_HOME = profile.codexHome;
  env.CODEX_SQLITE_HOME = profile.codexHome;
  return env;
}
