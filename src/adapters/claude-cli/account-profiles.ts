/**
 * Multi-account `CLAUDE_CONFIG_DIR` profile store and settings for `Claude Code (SDK)` (`claude-cli`).
 *
 * Strictly separate from OpenCodex's `anthropic` OAuth pool and `anthropic-apikey` accounts:
 * - `"default"` represents the operator's default OS Claude Code sign-in (no forced `CLAUDE_CONFIG_DIR`
 *   override unless inherited by the host process).
 * - Named profiles live in isolated `0o700` directories under `<OPENCODEX_HOME>/claude-cli-profiles/<slug>`
 *   (default `~/.opencodex/claude-cli-profiles/<slug>`) and run with `CLAUDE_CONFIG_DIR=<profileDir>`.
 *
 * Optional labels:
 * - Profile creation accepts an empty/omitted label or name and auto-assigns the next clean slug
 *   (`account-2`, `account-3`, ...).
 * - Once signed in or probed, the real account email / organization / subscription tier is extracted
 *   from `<configDir>/.claude.json` (never `../.claude.json`) or 0-turn status probes and exposed as
 *   the primary display label.
 *
 * Security invariants:
 * - Every filesystem access refuses symlinks via `lstatSync` and enforces private permissions.
 * - Named profiles are verified not to overlap `~/.claude` or inherited `CLAUDE_CONFIG_DIR`.
 * - Named profile credential reads NEVER fall back to the host's default macOS Keychain entry.
 * - OpenCodex never writes or persists OAuth access/refresh tokens into its own config or settings.
 */
import { randomUUID } from "node:crypto";
import { spawn as nodeSpawn } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { withConfigMutationLockSync } from "../../config/mutation-lock";
import { getConfigDir } from "../../config/paths";
import { assertNotRealClaudeConfigUnderTest, assertNotRealHomeUnderTest, isTestHomeGuardArmed } from "../../lib/test-home-guard";
import { hardenSecretDirAsync, windowsSecretAclApplies } from "../../lib/windows-secret-acl";
import { parseClaudeOauthPayload } from "../../oauth/local-token-detect";
import type { OAuthCredentials } from "../../oauth/types";
import { claudeSignedInIdentity } from "../../providers/claude-cli-usage-state";
import {
  claudeConfigDirKeychainService,
  deleteNamedProfileKeychainItems,
  type KeychainDeleteOutcome,
} from "./named-keychain";
import { computeCanonicalClaudeIdentityKey, namedClaudeProfileAuthority } from "./profile-identity";
import { blockClaudeProfileDirectory, isClaudeProfileDirectoryBlocked, retireClaudeProfileDirectory } from "./profile-leases";
import { retireClaudeSessionsForProfile } from "./session-pool";

export { claudeConfigDirKeychainService } from "./named-keychain";

export const DEFAULT_CLAUDE_CLI_PROFILE_NAME = "default";
export const CLAUDE_CLI_PROFILES_DIR = "claude-cli-profiles";
export const CLAUDE_CLI_SETTINGS_FILE = "claude-cli-settings.json";

const PROFILE_SLUG_RE = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_JSON_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_LABEL_CHARS = 64;
const NAMED_KEYCHAIN_TIMEOUT_MS = 5_000;
const NAMED_KEYCHAIN_BACKOFF_MS = 60_000;
const MAX_KEYCHAIN_STDOUT_BYTES = 1024 * 1024;

export type ClaudeCliPoolStrategy = "sticky-cache" | "round-robin" | "least-used" | "pinned";
export type ClaudeCliDelegationMode = "open" | "local-interactive-only";

export const VALID_CLAUDE_CLI_STRATEGIES: ReadonlySet<ClaudeCliPoolStrategy> = new Set([
  "sticky-cache",
  "round-robin",
  "least-used",
  "pinned",
]);

export const VALID_CLAUDE_CLI_DELEGATION_MODES: ReadonlySet<ClaudeCliDelegationMode> = new Set([
  "open",
  "local-interactive-only",
]);

export interface ClaudeCliProfileIdentity {
  email?: string;
  organizationName?: string;
  subscriptionTier?: string;
  accountUuid?: string;
}

export interface ClaudeCliProfileMetadata extends ClaudeCliProfileIdentity {
  label?: string;
  createdAt?: number;
  lastProbedAt?: number;
}

export interface ClaudeCliSettings {
  selected: string;
  strategy: ClaudeCliPoolStrategy;
  delegationMode: ClaudeCliDelegationMode;
  autoQuotaProbe: boolean;
  profiles: Record<string, ClaudeCliProfileMetadata>;
}

export interface ClaudeCliAccountProfile {
  readonly name: string;
  readonly isDefault: boolean;
  readonly configDir?: string;
  readonly authority: string;
  readonly label?: string;
  readonly identity: ClaudeCliProfileIdentity;
  readonly displayLabel: string;
  readonly hasLocalCredentials: boolean;
  /**
   * Hashed key of the account signed in right now, from the profile's own files. Absent when only the
   * macOS Keychain can tell. Never derived from saved metadata, which can describe an earlier sign-in.
   */
  readonly accountKey?: string;
}

export interface ClaudeCliProfileStoreOptions {
  configDir?: string;
  profilesRoot?: string;
  defaultClaudeHome?: string;
  hostClaudeConfigDir?: string;
  platform?: NodeJS.Platform;
  /** Override macOS Keychain item deletion (for tests). */
  deleteKeychainService?: (service: string) => Promise<KeychainDeleteOutcome>;
  /** How long a removal waits for running turns and CLI processes. */
  retireTimeoutMs?: number;
  /** How long one Keychain deletion may take (for tests). */
  keychainTimeoutMs?: number;
}

/** The only account a pinned pool may use cannot be removed without choosing another one first. */
export class ClaudeProfilePinnedError extends Error {
  constructor(name: string) {
    super(`Requests are pinned to Claude Code account "${name}". Select another account or change the pool strategy, then remove it.`);
    this.name = "ClaudeProfilePinnedError";
  }
}

/** A pool cannot be pinned to an account whose removal has started. */
export class ClaudeProfileChangingError extends Error {
  constructor(name: string) {
    super(`Claude Code account "${name}" is being added or removed. Try again when that has finished.`);
    this.name = "ClaudeProfileChangingError";
  }
}

function assertPinnable({ strategy, selected }: ClaudeCliSettings, root: string): void {
  if (strategy === "pinned" && isClaudeProfileDirectoryBlocked(join(root, selected))) {
    throw new ClaudeProfileChangingError(selected);
  }
}

export interface CreateClaudeCliProfileInput {
  /** Optional explicit slug; if omitted, derived from `label` or auto-assigned (`account-2`, ...). */
  name?: string;
  /** Optional user-friendly label (may be omitted or blank). */
  label?: string;
}

export interface NamedProfileCredentialRead {
  credentials: OAuthCredentials;
  subscriptionTier?: string;
}

export function validClaudeCliProfileName(name: string): boolean {
  return PROFILE_SLUG_RE.test(name) && name !== DEFAULT_CLAUDE_CLI_PROFILE_NAME;
}

export function resolveClaudeCliProfilesRoot(configDir = getConfigDir()): string {
  return join(configDir, CLAUDE_CLI_PROFILES_DIR);
}

function resolveRootPath(options: ClaudeCliProfileStoreOptions = {}): string {
  const configDir = options.configDir ?? getConfigDir();
  return resolve(options.profilesRoot ?? resolveClaudeCliProfilesRoot(configDir));
}

function canonicalOrResolved(targetPath: string): string {
  const abs = resolve(targetPath);
  const tail: string[] = [];
  let cursor = abs;
  while (true) {
    try {
      const real = realpathSync(cursor);
      return tail.length > 0 ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) return abs;
      tail.push(basename(cursor));
      cursor = parent;
    }
  }
}

function isSameOrInside(candidate: string, parent: string): boolean {
  const rel = relative(parent, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function protectedClaudeHomePaths(options: ClaudeCliProfileStoreOptions): string[] {
  const paths: string[] = [];
  if (options.defaultClaudeHome) {
    paths.push(resolve(options.defaultClaudeHome));
  } else {
    paths.push(join(homedir(), ".claude"));
    const envDir = process.env.CLAUDE_CONFIG_DIR?.trim();
    if (envDir) {
      paths.push(resolve(envDir));
    }
  }
  if (options.hostClaudeConfigDir?.trim()) {
    paths.push(resolve(options.hostClaudeConfigDir.trim()));
  }
  return paths;
}

export function assertIsolatedFromDefaultClaudeHome(
  candidatePath: string,
  options: ClaudeCliProfileStoreOptions = {},
): void {
  const candidateReal = canonicalOrResolved(candidatePath);
  for (const protectedPath of protectedClaudeHomePaths(options)) {
    const defaultReal = canonicalOrResolved(protectedPath);
    if (isSameOrInside(candidateReal, defaultReal) || isSameOrInside(defaultReal, candidateReal)) {
      throw new Error("Claude Code (SDK) named profiles must remain isolated from default ~/.claude and CLAUDE_CONFIG_DIR.");
    }
  }
}

// A simulated Keychain can run on Windows, where stat mode bits do not describe access.
function usesPosixPermissions(platform: NodeJS.Platform): boolean {
  return platform !== "win32" && !windowsSecretAclApplies();
}

function assertPrivateDirectory(dir: string, platform: NodeJS.Platform = process.platform): void {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) throw new Error("Claude Code (SDK) profile directory does not exist.");
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("Claude Code (SDK) profile directory must be a private directory, not a symlink.");
  }
  if (usesPosixPermissions(platform)) {
    const uid = process.getuid?.();
    if (uid !== undefined && stat.uid !== uid) {
      throw new Error("Claude Code (SDK) profile directory must be owned by the current user.");
    }
    // The owner bits matter too: one directory nobody can read must not break listing the others.
    if ((stat.mode & 0o777) !== 0o700) {
      throw new Error("Claude Code (SDK) profile directory must be private (mode 0700).");
    }
  }
}

function isPrivateDirectory(dir: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    assertPrivateDirectory(dir, platform);
    return true;
  } catch {
    return false;
  }
}

/** File details, or undefined for a file that is missing or in a directory this process cannot read. */
function statIfReadable(filePath: string): Stats | undefined {
  try {
    return lstatSync(filePath);
  } catch {
    return undefined;
  }
}

function readBoundedRegularJson(filePath: string, platform: NodeJS.Platform = process.platform): Record<string, unknown> | undefined {
  try {
    const stat = lstatSync(filePath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size === 0 || stat.size > MAX_JSON_FILE_BYTES) {
      return undefined;
    }
    if (usesPosixPermissions(platform)) {
      const uid = process.getuid?.();
      if (uid !== undefined && stat.uid !== uid) return undefined;
    }
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeOptionalString(value: unknown, maxChars = 160): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/[\r\n\t]+/g, " ").trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxChars) : undefined;
}

function normalizeSubscriptionTier(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim();
  if (!cleaned) return undefined;
  const lower = cleaned.toLowerCase();
  if (lower.includes("max_20") || lower.includes("max 20") || lower.includes("20x")) return "Max 20x";
  if (lower.includes("max_5") || lower.includes("max 5") || lower.includes("5x")) return "Max 5x";
  if (lower.includes("max")) return "Max";
  if (lower.includes("pro")) return "Pro";
  if (lower.includes("enterprise")) return "Enterprise";
  if (lower.includes("team")) return "Team";
  if (lower.includes("free")) return "Free";
  return cleaned.slice(0, 48);
}

/**
 * Read non-secret account identity from `<configDir>/.claude.json` (never `../.claude.json`)
 * and optional subscription tier metadata from `<configDir>/.credentials.json`.
 */
export function readClaudeProfileLocalIdentity(
  configDir: string,
  platform: NodeJS.Platform = process.platform,
): ClaudeCliProfileIdentity {
  const identity: ClaudeCliProfileIdentity = {};
  const claudeJson = readBoundedRegularJson(join(configDir, ".claude.json"), platform);
  const oauthAccount = claudeJson?.oauthAccount;
  if (oauthAccount && typeof oauthAccount === "object" && !Array.isArray(oauthAccount)) {
    const acct = oauthAccount as Record<string, unknown>;
    identity.email = sanitizeOptionalString(acct.emailAddress ?? acct.email, 160);
    identity.organizationName = sanitizeOptionalString(acct.organizationName ?? acct.orgName, 120);
    identity.accountUuid = sanitizeOptionalString(acct.accountUuid, 128);
    identity.subscriptionTier = normalizeSubscriptionTier(
      sanitizeOptionalString(acct.subscriptionType ?? acct.rateLimitTier ?? acct.billingType, 64),
    );
  }
  const credJson = readBoundedRegularJson(join(configDir, ".credentials.json"), platform);
  const aiOauth = credJson?.claudeAiOauth;
  if (aiOauth && typeof aiOauth === "object" && !Array.isArray(aiOauth)) {
    const oauth = aiOauth as Record<string, unknown>;
    if (!identity.subscriptionTier) {
      identity.subscriptionTier = normalizeSubscriptionTier(
        sanitizeOptionalString(oauth.rateLimitTier ?? oauth.subscriptionType, 64),
      );
    }
  }
  return identity;
}

// Every pool selection asks for the default account, and `~/.claude.json` can hold megabytes of history.
let defaultAccountRead: { file: string; mtimeMs: number; size: number; accountUuid: string | undefined } | undefined;

/**
 * Shared default-profile account UUID resolver used by both `usage-admission.ts` and
 * `quota-probe.ts` so both paths always derive the exact same canonical SHA-256 identity key,
 * including the standard setup where `CLAUDE_CONFIG_DIR` is unset (reading `~/.claude.json`).
 */
export function readDefaultClaudeAccountUuid(options: {
  configDir?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
} = {}): string | undefined {
  const explicitHome = options.homeDir?.trim();
  const explicitDir = options.configDir?.trim() || (explicitHome ? undefined : process.env.CLAUDE_CONFIG_DIR?.trim());
  if (!explicitDir && !explicitHome && isTestHomeGuardArmed()) return undefined;
  const configFile = explicitDir
    ? join(explicitDir, ".claude.json")
    : join(explicitHome || homedir(), ".claude.json");
  const stat = statIfReadable(configFile);
  if (!stat) return undefined;
  const { mtimeMs, size } = stat;
  if (defaultAccountRead?.file === configFile && defaultAccountRead.mtimeMs === mtimeMs && defaultAccountRead.size === size) {
    return defaultAccountRead.accountUuid;
  }
  const claudeJson = readBoundedRegularJson(configFile, options.platform ?? process.platform);
  const oauthAccount = claudeJson?.oauthAccount;
  const accountUuid = oauthAccount && typeof oauthAccount === "object" && !Array.isArray(oauthAccount)
    ? sanitizeOptionalString((oauthAccount as Record<string, unknown>).accountUuid, 128)
    : undefined;
  // A torn read of a file being rewritten must not be remembered as "no account".
  if (claudeJson) defaultAccountRead = { file: configFile, mtimeMs, size, accountUuid };
  return accountUuid;
}

// One process-wide Keychain slot prevents multiple concurrent unlock prompts across profiles,
// and `pendingNamedKeychainReads` shares an in-flight read instead of returning null.
let namedKeychainRunning = false;
let namedKeychainBackoffUntil = 0;
const pendingNamedKeychainReads = new Map<string, Promise<string | null>>();

/**
 * Async, non-killing macOS Keychain reader for a named profile's exact suffixed service name.
 * Never kills a blocked `security` child (#8161) and never queries the default Keychain item.
 */
export async function readNamedProfileKeychainPayloadAsync(
  profileDir: string,
  options: {
    platform?: NodeJS.Platform;
    readService?: (serviceName: string) => Promise<string | null>;
  } = {},
): Promise<string | null> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") return null;
  const serviceName = claudeConfigDirKeychainService(profileDir);
  if (options.readService) {
    return options.readService(serviceName).catch(() => null);
  }
  if (isTestHomeGuardArmed()) return null;
  const inflight = pendingNamedKeychainReads.get(serviceName);
  if (inflight) return inflight;
  const now = Date.now();
  if (namedKeychainRunning || now < namedKeychainBackoffUntil) return null;
  namedKeychainRunning = true;
  const promise = new Promise<string | null>(resolve => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const chunks: Buffer[] = [];
    let bytes = 0;
    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      pendingNamedKeychainReads.delete(serviceName);
      resolve(value);
    };
    let child: ReturnType<typeof nodeSpawn>;
    try {
      child = nodeSpawn("security", ["find-generic-password", "-s", serviceName, "-w"], {
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      namedKeychainRunning = false;
      finish(null);
      return;
    }
    timer = setTimeout(() => {
      namedKeychainBackoffUntil = Date.now() + NAMED_KEYCHAIN_BACKOFF_MS;
      child.unref?.();
      (child.stdout as { unref?: () => unknown } | null)?.unref?.();
      finish(null);
    }, NAMED_KEYCHAIN_TIMEOUT_MS);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      bytes += buf.length;
      if (bytes <= MAX_KEYCHAIN_STDOUT_BYTES) chunks.push(buf);
    });
    child.once("error", () => {
      if (child.pid === undefined) namedKeychainRunning = false;
      finish(null);
    });
    child.once("close", code => {
      namedKeychainRunning = false;
      if (code !== 0 || bytes === 0 || bytes > MAX_KEYCHAIN_STDOUT_BYTES) {
        finish(null);
        return;
      }
      finish(Buffer.concat(chunks).toString("utf8").trim() || null);
    });
  });
  pendingNamedKeychainReads.set(serviceName, promise);
  return promise;
}

function parseNamedProfileCredentialPayload(raw: string): NamedProfileCredentialRead | null {
  const credentials = parseClaudeOauthPayload(raw);
  if (!credentials) return null;
  let subscriptionTier: string | undefined;
  try {
    const parsed = JSON.parse(raw) as { claudeAiOauth?: { rateLimitTier?: unknown; subscriptionType?: unknown } };
    subscriptionTier = normalizeSubscriptionTier(
      sanitizeOptionalString(parsed.claudeAiOauth?.rateLimitTier ?? parsed.claudeAiOauth?.subscriptionType, 64),
    );
  } catch { /* ignore metadata parse failure */ }
  return { credentials, ...(subscriptionTier ? { subscriptionTier } : {}) };
}

/**
 * Read a named profile's `<profileDir>/.credentials.json` strictly isolated from the default
 * macOS Keychain. Returns null if the file is missing, a symlink, unreadable, or malformed.
 */
export function readNamedProfileCredentialsFile(
  profileDir: string,
  platform: NodeJS.Platform = process.platform,
): NamedProfileCredentialRead | null {
  if (!isPrivateDirectory(profileDir, platform)) return null;
  const credPath = join(profileDir, ".credentials.json");
  try {
    const stat = lstatSync(credPath, { throwIfNoEntry: false });
    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size === 0 || stat.size > MAX_JSON_FILE_BYTES) {
      return null;
    }
    if (usesPosixPermissions(platform)) {
      const uid = process.getuid?.();
      if (uid !== undefined && stat.uid !== uid) return null;
      if ((stat.mode & 0o077) !== 0) return null;
    }
    const raw = readFileSync(credPath, "utf8").trim();
    return parseNamedProfileCredentialPayload(raw);
  } catch {
    return null;
  }
}

/**
 * Async credential read for a named `CLAUDE_CONFIG_DIR` profile: checks `<profileDir>/.credentials.json`
 * first, then on macOS checks ONLY the exact `Claude Code-credentials-<8-hex-hash>` Keychain item.
 * NEVER falls back to the unsuffixed default `"Claude Code-credentials"` Keychain item.
 */
export async function readNamedProfileCredentialsAsync(
  profileDir: string,
  options: {
    platform?: NodeJS.Platform;
    readKeychainService?: (serviceName: string) => Promise<string | null>;
  } = {},
): Promise<NamedProfileCredentialRead | null> {
  const platform = options.platform ?? process.platform;
  const fromFile = readNamedProfileCredentialsFile(profileDir, platform);
  if (fromFile) return fromFile;
  if (!isPrivateDirectory(profileDir, platform)) return null;
  const rawKeychain = await readNamedProfileKeychainPayloadAsync(profileDir, {
    platform,
    readService: options.readKeychainService,
  });
  return rawKeychain ? parseNamedProfileCredentialPayload(rawKeychain) : null;
}

export function formatClaudeProfileDisplayLabel(
  name: string,
  identity: ClaudeCliProfileIdentity,
  userLabel?: string,
): string {
  const email = sanitizeOptionalString(identity.email, 160);
  const org = sanitizeOptionalString(identity.organizationName, 120);
  const tier = sanitizeOptionalString(identity.subscriptionTier, 48);
  const suffixParts = [org, tier].filter((part): part is string => Boolean(part));
  if (email) {
    return suffixParts.length > 0 ? `${email} (${suffixParts.join(" · ")})` : email;
  }
  if (org) {
    return tier ? `${org} (${tier})` : org;
  }
  const cleanLabel = sanitizeOptionalString(userLabel, MAX_LABEL_CHARS);
  if (cleanLabel) return cleanLabel;
  if (name === DEFAULT_CLAUDE_CLI_PROFILE_NAME) {
    return tier ? `Default (OS Login · ${tier})` : "Default (OS Login)";
  }
  return tier ? `${name} (${tier})` : name;
}

function defaultSettings(): ClaudeCliSettings {
  return {
    selected: DEFAULT_CLAUDE_CLI_PROFILE_NAME,
    strategy: "sticky-cache",
    delegationMode: "open",
    autoQuotaProbe: true,
    profiles: {},
  };
}

function settingsFilePath(configDir = getConfigDir()): string {
  return join(configDir, CLAUDE_CLI_SETTINGS_FILE);
}

function parseProfileMetadata(raw: unknown): ClaudeCliProfileMetadata | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const meta: ClaudeCliProfileMetadata = {};
  const label = sanitizeOptionalString(rec.label, MAX_LABEL_CHARS);
  if (label) meta.label = label;
  const email = sanitizeOptionalString(rec.email, 160);
  if (email) meta.email = email;
  const organizationName = sanitizeOptionalString(rec.organizationName, 120);
  if (organizationName) meta.organizationName = organizationName;
  const subscriptionTier = normalizeSubscriptionTier(sanitizeOptionalString(rec.subscriptionTier, 64));
  if (subscriptionTier) meta.subscriptionTier = subscriptionTier;
  const accountUuid = sanitizeOptionalString(rec.accountUuid, 128);
  if (accountUuid) meta.accountUuid = accountUuid;
  if (typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt)) meta.createdAt = rec.createdAt;
  if (typeof rec.lastProbedAt === "number" && Number.isFinite(rec.lastProbedAt)) meta.lastProbedAt = rec.lastProbedAt;
  return meta;
}

export function readClaudeCliSettings(configDir = getConfigDir()): ClaudeCliSettings {
  const file = settingsFilePath(configDir);
  const parsed = readBoundedRegularJson(file);
  if (!parsed) return defaultSettings();
  const rawSelected = typeof parsed.selected === "string" ? parsed.selected.trim() : "";
  const selected = rawSelected === DEFAULT_CLAUDE_CLI_PROFILE_NAME || validClaudeCliProfileName(rawSelected)
    ? rawSelected
    : DEFAULT_CLAUDE_CLI_PROFILE_NAME;
  const rawStrategy = typeof parsed.strategy === "string" ? parsed.strategy.trim() : "";
  const strategy: ClaudeCliPoolStrategy = VALID_CLAUDE_CLI_STRATEGIES.has(rawStrategy as ClaudeCliPoolStrategy)
    ? (rawStrategy as ClaudeCliPoolStrategy)
    : "sticky-cache";
  const rawDelegation = typeof parsed.delegationMode === "string" ? parsed.delegationMode.trim() : "";
  const delegationMode: ClaudeCliDelegationMode = VALID_CLAUDE_CLI_DELEGATION_MODES.has(rawDelegation as ClaudeCliDelegationMode)
    ? (rawDelegation as ClaudeCliDelegationMode)
    : "open";
  const autoQuotaProbe = typeof parsed.autoQuotaProbe === "boolean" ? parsed.autoQuotaProbe : true;
  const profiles: Record<string, ClaudeCliProfileMetadata> = {};
  if (parsed.profiles && typeof parsed.profiles === "object" && !Array.isArray(parsed.profiles)) {
    for (const [key, value] of Object.entries(parsed.profiles as Record<string, unknown>)) {
      if (key !== DEFAULT_CLAUDE_CLI_PROFILE_NAME && !validClaudeCliProfileName(key)) continue;
      const meta = parseProfileMetadata(value);
      if (meta) profiles[key] = meta;
    }
  }
  return { selected, strategy, delegationMode, autoQuotaProbe, profiles };
}

function writeClaudeCliSettingsAtomic(settings: ClaudeCliSettings, configDir = getConfigDir()): void {
  if (isTestHomeGuardArmed()) assertNotRealHomeUnderTest(configDir);
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const file = settingsFilePath(configDir);
  const existing = lstatSync(file, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) {
    throw new Error("Claude Code (SDK) settings file must not be a symlink.");
  }
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function updateClaudeCliSettings(
  patch: Partial<Pick<ClaudeCliSettings, "selected" | "strategy" | "delegationMode" | "autoQuotaProbe">> & {
    profileLabels?: Record<string, string | null>;
  },
  configDir = getConfigDir(),
): ClaudeCliSettings {
  return withConfigMutationLockSync(() => {
    const current = readClaudeCliSettings(configDir);
    const next: ClaudeCliSettings = {
      ...current,
      profiles: { ...current.profiles },
    };
    if (patch.selected !== undefined) {
      if (patch.selected !== DEFAULT_CLAUDE_CLI_PROFILE_NAME && !validClaudeCliProfileName(patch.selected)) {
        throw new Error("Invalid Claude Code (SDK) account selection.");
      }
      next.selected = patch.selected;
    }
    if (patch.strategy !== undefined) {
      if (!VALID_CLAUDE_CLI_STRATEGIES.has(patch.strategy)) {
        throw new Error(`Invalid Claude Code (SDK) pool strategy: ${patch.strategy}`);
      }
      next.strategy = patch.strategy;
    }
    if (patch.delegationMode !== undefined) {
      if (!VALID_CLAUDE_CLI_DELEGATION_MODES.has(patch.delegationMode)) {
        throw new Error(`Invalid Claude Code (SDK) delegation mode: ${patch.delegationMode}`);
      }
      next.delegationMode = patch.delegationMode;
    }
    if (patch.autoQuotaProbe !== undefined) {
      next.autoQuotaProbe = Boolean(patch.autoQuotaProbe);
    }
    if (patch.profileLabels) {
      for (const [profileName, rawLabel] of Object.entries(patch.profileLabels)) {
        if (profileName !== DEFAULT_CLAUDE_CLI_PROFILE_NAME && !validClaudeCliProfileName(profileName)) continue;
        const prev = next.profiles[profileName] ?? {};
        const clean = rawLabel === null ? undefined : sanitizeOptionalString(rawLabel, MAX_LABEL_CHARS);
        const updated: ClaudeCliProfileMetadata = { ...prev };
        if (clean) updated.label = clean;
        else delete updated.label;
        next.profiles[profileName] = updated;
      }
    }
    if (patch.selected !== undefined || patch.strategy !== undefined) assertPinnable(next, resolveRootPath({ configDir }));
    writeClaudeCliSettingsAtomic(next, configDir);
    return next;
  }, configDir);
}

/**
 * Persist non-secret extracted account identity (email / org / subscription tier / uuid) for a
 * profile so the UI and management API immediately show the real identity as the primary display label.
 */
export function recordClaudeCliProfileIdentity(
  profileName: string,
  identity: ClaudeCliProfileIdentity,
  configDir = getConfigDir(),
  now = Date.now(),
): ClaudeCliSettings {
  if (profileName !== DEFAULT_CLAUDE_CLI_PROFILE_NAME && !validClaudeCliProfileName(profileName)) {
    throw new Error("Invalid Claude Code (SDK) profile name.");
  }
  return withConfigMutationLockSync(() => {
    const current = readClaudeCliSettings(configDir);
    const prev = current.profiles[profileName] ?? {};
    const merged: ClaudeCliProfileMetadata = {
      ...prev,
      ...(sanitizeOptionalString(identity.email, 160) ? { email: sanitizeOptionalString(identity.email, 160) } : {}),
      ...(sanitizeOptionalString(identity.organizationName, 120)
        ? { organizationName: sanitizeOptionalString(identity.organizationName, 120) }
        : {}),
      ...(normalizeSubscriptionTier(sanitizeOptionalString(identity.subscriptionTier, 64))
        ? { subscriptionTier: normalizeSubscriptionTier(sanitizeOptionalString(identity.subscriptionTier, 64)) }
        : {}),
      ...(sanitizeOptionalString(identity.accountUuid, 128)
        ? { accountUuid: sanitizeOptionalString(identity.accountUuid, 128) }
        : {}),
      lastProbedAt: now,
    };
    const next: ClaudeCliSettings = {
      ...current,
      profiles: {
        ...current.profiles,
        [profileName]: merged,
      },
    };
    writeClaudeCliSettingsAtomic(next, configDir);
    return next;
  }, configDir);
}

function existingProfileSlugs(root: string, platform: NodeJS.Platform = process.platform): Set<string> {
  const slugs = new Set<string>();
  const rootStat = lstatSync(root, { throwIfNoEntry: false });
  if (!rootStat) return slugs;
  assertPrivateDirectory(root, platform);
  for (const entry of readdirSync(root)) {
    if (!validClaudeCliProfileName(entry)) continue;
    const entryPath = join(root, entry);
    if (isPrivateDirectory(entryPath, platform)) {
      slugs.add(entry);
    }
  }
  return slugs;
}

function slugifyOptionalLabel(raw: string): string | undefined {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  if (!slug || !/^[a-z]/.test(slug) || slug === DEFAULT_CLAUDE_CLI_PROFILE_NAME) return undefined;
  return validClaudeCliProfileName(slug) ? slug : undefined;
}

/**
 * Allocate a clean slug for a new Claude Code (SDK) profile:
 * - When `name` and `label` are omitted or empty, assigns the lowest unused `account-2`, `account-3`, ...
 * - When an explicit `name` is supplied, validates it strictly and rejects collisions.
 * - When only a free-form `label` is supplied, derives a clean slug (or falls back to `account-N`).
 */
export function allocateClaudeCliProfileSlug(
  existing: ReadonlySet<string>,
  input: CreateClaudeCliProfileInput = {},
): string {
  const explicitName = input.name?.trim();
  if (explicitName) {
    if (!validClaudeCliProfileName(explicitName)) {
      throw new Error("Invalid Claude Code (SDK) profile name. Use lowercase letters, digits, and hyphens.");
    }
    if (existing.has(explicitName)) {
      throw new Error(`Claude Code (SDK) profile "${explicitName}" already exists.`);
    }
    return explicitName;
  }
  const label = input.label?.trim();
  if (label) {
    const candidate = slugifyOptionalLabel(label);
    if (candidate && !existing.has(candidate)) {
      return candidate;
    }
    if (candidate) {
      for (let i = 2; i < 10_000; i++) {
        const suffix = `-${i}`;
        const numbered = `${candidate.slice(0, 32 - suffix.length)}${suffix}`;
        if (validClaudeCliProfileName(numbered) && !existing.has(numbered)) return numbered;
      }
    }
  }
  for (let index = 2; index < 10_000; index++) {
    const auto = `account-${index}`;
    if (!existing.has(auto)) return auto;
  }
  throw new Error("Unable to allocate a Claude Code (SDK) profile slug.");
}

async function ensurePrivateDir(dir: string, platform: NodeJS.Platform): Promise<void> {
  if (isTestHomeGuardArmed()) {
    assertNotRealHomeUnderTest(dir);
    assertNotRealClaudeConfigUnderTest(dir, "create Claude CLI profile directory");
  }
  const existing = lstatSync(dir, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error("Claude Code (SDK) profile directory must be a private directory, not a symlink.");
    }
  } else {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (usesPosixPermissions(platform)) chmodSync(dir, 0o700);
  if (windowsSecretAclApplies()) {
    await hardenSecretDirAsync(dir, { required: true });
  }
  assertPrivateDirectory(dir, platform);
}

/**
 * Create a new isolated `CLAUDE_CONFIG_DIR` profile under `<OPENCODEX_HOME>/claude-cli-profiles/<slug>`.
 * Supports zero-friction creation with empty/omitted label.
 */
export async function createClaudeCliProfile(
  input: CreateClaudeCliProfileInput = {},
  options: ClaudeCliProfileStoreOptions = {},
): Promise<ClaudeCliAccountProfile> {
  const configDir = options.configDir ?? getConfigDir();
  const platform = options.platform ?? process.platform;
  const root = resolveRootPath(options);
  assertIsolatedFromDefaultClaudeHome(root, options);
  await ensurePrivateDir(root, platform);

  const label = sanitizeOptionalString(input.label, MAX_LABEL_CHARS);
  // No turn may use the directory until it is hardened. The block also reserves the name.
  const { slug, blocked } = withConfigMutationLockSync(() => {
    const taken = existingProfileSlugs(root, platform);
    let allocated = allocateClaudeCliProfileSlug(taken, input);
    while (isClaudeProfileDirectoryBlocked(join(root, allocated))
      || lstatSync(join(root, allocated), { throwIfNoEntry: false })) {
      taken.add(allocated);
      allocated = allocateClaudeCliProfileSlug(taken, input);
    }
    return { slug: allocated, blocked: blockClaudeProfileDirectory(join(root, allocated))! };
  }, configDir);

  const profileDir = join(root, slug);
  try {
    assertIsolatedFromDefaultClaudeHome(profileDir, options);
    if (isTestHomeGuardArmed()) {
      assertNotRealHomeUnderTest(profileDir);
      assertNotRealClaudeConfigUnderTest(profileDir, "create Claude CLI profile");
    }
    // A directory deleted by hand leaves its Keychain item behind for the next one at this path. The item
    // goes before the directory exists, so an interrupted creation never leaves a profile that has it.
    await deleteNamedProfileKeychainItems(profileDir, keychainOptions(options));
    withConfigMutationLockSync(() => {
      mkdirSync(profileDir, { mode: 0o700 });
      try {
        if (usesPosixPermissions(platform)) chmodSync(profileDir, 0o700);
        const settings = readClaudeCliSettings(configDir);
        writeClaudeCliSettingsAtomic({
          ...settings,
          profiles: {
            ...settings.profiles,
            [slug]: {
              ...(label ? { label } : {}),
              createdAt: Date.now(),
            },
          },
        }, configDir);
      } catch (error) {
        rmSync(profileDir, { recursive: true, force: true });
        throw error;
      }
    }, configDir);
    try {
      if (windowsSecretAclApplies()) {
        await hardenSecretDirAsync(profileDir, { required: true });
      }
      assertPrivateDirectory(profileDir, platform);
    } catch (error) {
      try {
        detachAndDeleteProfile(slug, root, options);
      } catch { /* The reason creation failed is the one worth reporting. */ }
      throw error;
    }
  } finally {
    blocked[Symbol.dispose]();
  }

  const created = resolveClaudeCliProfile(slug, options);
  if (!created) {
    throw new Error(`Created Claude Code (SDK) profile "${slug}" could not be verified.`);
  }
  return created;
}

function keychainOptions(options: ClaudeCliProfileStoreOptions) {
  return {
    platform: options.platform,
    deleteService: options.deleteKeychainService,
    timeoutMs: options.keychainTimeoutMs,
  };
}

function assertNotPinned(name: string, options: ClaudeCliProfileStoreOptions): void {
  const { strategy, selected } = readClaudeCliSettings(options.configDir ?? getConfigDir());
  if (strategy === "pinned" && selected === name) throw new ClaudeProfilePinnedError(name);
}

/** Drop a profile's metadata, moving the selection back to the default sign-in when it was selected. */
function settingsWithoutProfile(settings: ClaudeCliSettings, name: string): ClaudeCliSettings {
  const profiles = { ...settings.profiles };
  delete profiles[name];
  return {
    ...settings,
    selected: settings.selected === name ? DEFAULT_CLAUDE_CLI_PROFILE_NAME : settings.selected,
    profiles,
  };
}

/**
 * Remove a named Claude Code (SDK) profile. New turns stop using it at once. The directory goes
 * only after running turns and retained CLI processes have ended, and after its Keychain item is
 * deleted, so a later profile with the same name cannot inherit the sign-in. Throws
 * `ClaudeProfilePinnedError`, `ClaudeProfileInUseError` or `ClaudeKeychainRemovalError` with the profile
 * still in place.
 */
export async function removeClaudeCliProfile(
  name: string,
  options: ClaudeCliProfileStoreOptions = {},
): Promise<void> {
  if (!validClaudeCliProfileName(name)) {
    throw new Error("Choose a named Claude Code (SDK) profile to remove.");
  }
  const root = resolveRootPath(options);
  assertIsolatedFromDefaultClaudeHome(root, options);
  assertNotPinned(name, options);
  const dir = join(root, name);
  await retireClaudeProfileDirectory(name, dir, {
    closeSessions: () => retireClaudeSessionsForProfile(name),
    remove: async () => {
      // Checked again, because the selection may have changed while waiting.
      assertNotPinned(name, options);
      await deleteNamedProfileKeychainItems(dir, keychainOptions(options));
      detachAndDeleteProfile(name, root, options);
    },
  }, options.retireTimeoutMs);
}

function detachAndDeleteProfile(name: string, root: string, options: ClaudeCliProfileStoreOptions): void {
  const configDir = options.configDir ?? getConfigDir();
  const platform = options.platform ?? process.platform;
  withConfigMutationLockSync(() => {
    const settings = readClaudeCliSettings(configDir);
    const dropMetadata = (): void => {
      if (settings.selected === name || Object.prototype.hasOwnProperty.call(settings.profiles, name)) {
        writeClaudeCliSettingsAtomic(settingsWithoutProfile(settings, name), configDir);
      }
    };
    if (!lstatSync(root, { throwIfNoEntry: false })) {
      dropMetadata();
      return;
    }
    assertPrivateDirectory(root, platform);
    // Sweep any leftover detached directories from an interrupted prior removal.
    for (const entry of readdirSync(root)) {
      if (entry.startsWith(`.removing-${name}-`)) {
        rmSync(join(root, entry), { recursive: true, force: true });
      }
    }
    const dir = join(root, name);
    assertIsolatedFromDefaultClaudeHome(dir, options);
    if (!lstatSync(dir, { throwIfNoEntry: false })) {
      dropMetadata();
      return;
    }
    assertPrivateDirectory(dir, platform);
    const retired = join(root, `.removing-${name}-${randomUUID().slice(0, 8)}`);
    writeClaudeCliSettingsAtomic(settingsWithoutProfile(settings, name), configDir);
    try {
      renameSync(dir, retired);
    } catch (error) {
      // Always restore settings on failed rename so neither selection nor sibling metadata is lost.
      writeClaudeCliSettingsAtomic(settings, configDir);
      throw error;
    }
    rmSync(retired, { recursive: true, force: true });
  }, configDir);
}

/** Select `"default"` or an existing validated named profile. */
export function selectClaudeCliProfile(
  name: string,
  options: ClaudeCliProfileStoreOptions = {},
): ClaudeCliSettings {
  const configDir = options.configDir ?? getConfigDir();
  const platform = options.platform ?? process.platform;
  const root = resolveRootPath(options);
  return withConfigMutationLockSync(() => {
    if (name !== DEFAULT_CLAUDE_CLI_PROFILE_NAME) {
      if (!validClaudeCliProfileName(name)) {
        throw new Error("Invalid Claude Code (SDK) profile name.");
      }
      const existing = existingProfileSlugs(root, platform);
      if (!existing.has(name)) {
        throw new Error(`Unknown Claude Code (SDK) profile: ${name}`);
      }
    }
    const current = readClaudeCliSettings(configDir);
    const next: ClaudeCliSettings = { ...current, selected: name };
    assertPinnable(next, root);
    writeClaudeCliSettingsAtomic(next, configDir);
    return next;
  }, configDir);
}

function accountKeyField(accountUuid?: string, refreshToken?: string): { accountKey?: string } {
  const accountKey = computeCanonicalClaudeIdentityKey(accountUuid, refreshToken);
  return accountKey ? { accountKey } : {};
}

function hasNamedProfileMetadata(settings: ClaudeCliSettings): boolean {
  return Object.keys(settings.profiles).some(name => name !== DEFAULT_CLAUDE_CLI_PROFILE_NAME);
}

function buildDefaultProfile(
  settings: ClaudeCliSettings,
  options: ClaudeCliProfileStoreOptions,
): ClaudeCliAccountProfile {
  const configDir = options.configDir ?? getConfigDir();
  const platform = options.platform ?? process.platform;
  const envDir = options.hostClaudeConfigDir?.trim() || process.env.CLAUDE_CONFIG_DIR?.trim();
  const localDir = envDir || (options.defaultClaudeHome ? resolve(options.defaultClaudeHome) : undefined);
  const localIdentity = localDir && !isTestHomeGuardArmed()
    ? readClaudeProfileLocalIdentity(localDir, platform)
    : options.defaultClaudeHome
      ? readClaudeProfileLocalIdentity(resolve(options.defaultClaudeHome), platform)
      : {};
  const saved = settings.profiles[DEFAULT_CLAUDE_CLI_PROFILE_NAME] ?? {};
  const identity: ClaudeCliProfileIdentity = {
    email: localIdentity.email ?? saved.email,
    organizationName: localIdentity.organizationName ?? saved.organizationName,
    subscriptionTier: localIdentity.subscriptionTier ?? saved.subscriptionTier,
    accountUuid: localIdentity.accountUuid ?? saved.accountUuid,
  };
  const hasLocalCredentials = Boolean(
    localDir
    && statIfReadable(join(localDir, ".credentials.json"))?.isFile(),
  );
  // `~/.claude.json` can be large, so it is read only when there is another profile to choose from.
  const accountUuid = localIdentity.accountUuid
    ?? (options.defaultClaudeHome || !hasNamedProfileMetadata(settings) ? undefined : readDefaultClaudeAccountUuid());
  return {
    name: DEFAULT_CLAUDE_CLI_PROFILE_NAME,
    isDefault: true,
    ...(envDir ? { configDir: envDir } : {}),
    authority: JSON.stringify(["claude-cli", configDir, DEFAULT_CLAUDE_CLI_PROFILE_NAME, envDir ?? ""]),
    ...(saved.label ? { label: saved.label } : {}),
    identity,
    displayLabel: formatClaudeProfileDisplayLabel(DEFAULT_CLAUDE_CLI_PROFILE_NAME, identity, saved.label),
    hasLocalCredentials,
    ...accountKeyField(accountUuid),
  };
}

function buildNamedProfile(
  name: string,
  root: string,
  settings: ClaudeCliSettings,
  options: ClaudeCliProfileStoreOptions,
): ClaudeCliAccountProfile | undefined {
  const configDir = options.configDir ?? getConfigDir();
  const platform = options.platform ?? process.platform;
  if (!validClaudeCliProfileName(name)) return undefined;
  const dir = join(root, name);
  if (!isPrivateDirectory(dir, platform)) return undefined;
  let authority: string;
  try {
    authority = namedClaudeProfileAuthority(configDir, name, dir);
  } catch {
    return undefined; // Removed since the check above.
  }
  const localIdentity = readClaudeProfileLocalIdentity(dir, platform);
  const saved = settings.profiles[name] ?? {};
  const identity: ClaudeCliProfileIdentity = {
    email: localIdentity.email ?? saved.email,
    organizationName: localIdentity.organizationName ?? saved.organizationName,
    subscriptionTier: localIdentity.subscriptionTier ?? saved.subscriptionTier,
    accountUuid: localIdentity.accountUuid ?? saved.accountUuid,
  };
  const credRead = readNamedProfileCredentialsFile(dir, platform);
  if (credRead?.subscriptionTier && !identity.subscriptionTier) {
    identity.subscriptionTier = credRead.subscriptionTier;
  }
  return {
    name,
    isDefault: false,
    configDir: dir,
    authority,
    ...(saved.label ? { label: saved.label } : {}),
    identity,
    displayLabel: formatClaudeProfileDisplayLabel(name, identity, saved.label),
    hasLocalCredentials: credRead !== null,
    ...accountKeyField(localIdentity.accountUuid, credRead?.credentials.refresh),
  };
}

/** List `"default"` followed by every valid private named profile in sorted slug order. */
export function listClaudeCliProfiles(options: ClaudeCliProfileStoreOptions = {}): ClaudeCliAccountProfile[] {
  const configDir = options.configDir ?? getConfigDir();
  const platform = options.platform ?? process.platform;
  const root = resolveRootPath(options);
  const settings = readClaudeCliSettings(configDir);
  const profiles: ClaudeCliAccountProfile[] = [buildDefaultProfile(settings, options)];
  if (!isPrivateDirectory(root, platform)) return profiles;
  const names = [...existingProfileSlugs(root, platform)].sort();
  for (const name of names) {
    const built = buildNamedProfile(name, root, settings, options);
    if (built) profiles.push(built);
  }
  return profiles;
}

/**
 * Hashed key of the account signed in to a profile at this moment, without a Keychain read. For the
 * default sign-in it falls back to the last account this process read.
 */
export function readLiveClaudeAccountKey(
  profile: Pick<ClaudeCliAccountProfile, "isDefault" | "configDir">,
): string | undefined {
  if (profile.isDefault) {
    return computeCanonicalClaudeIdentityKey(readDefaultClaudeAccountUuid({ configDir: profile.configDir }))
      ?? claudeSignedInIdentity() ?? undefined;
  }
  if (!profile.configDir) return undefined;
  return computeCanonicalClaudeIdentityKey(
    readClaudeProfileLocalIdentity(profile.configDir).accountUuid,
    readNamedProfileCredentialsFile(profile.configDir)?.credentials.refresh,
  );
}

/** Resolve one profile (`"default"` or a valid named slug). */
export function resolveClaudeCliProfile(
  name: string,
  options: ClaudeCliProfileStoreOptions = {},
): ClaudeCliAccountProfile | undefined {
  const configDir = options.configDir ?? getConfigDir();
  const settings = readClaudeCliSettings(configDir);
  if (name === DEFAULT_CLAUDE_CLI_PROFILE_NAME) {
    return buildDefaultProfile(settings, options);
  }
  if (!validClaudeCliProfileName(name)) return undefined;
  const root = resolveRootPath(options);
  if (!isPrivateDirectory(root, options.platform ?? process.platform)) return undefined;
  return buildNamedProfile(name, root, settings, options);
}

/** Resolve the currently selected profile, falling back cleanly to `"default"` if removed. */
export function selectedClaudeCliProfile(options: ClaudeCliProfileStoreOptions = {}): ClaudeCliAccountProfile {
  const configDir = options.configDir ?? getConfigDir();
  const settings = readClaudeCliSettings(configDir);
  return resolveClaudeCliProfile(settings.selected, options) ?? buildDefaultProfile(settings, options);
}
