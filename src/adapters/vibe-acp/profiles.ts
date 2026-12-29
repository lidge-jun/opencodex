/**
 * Multi-profile directory isolation and D18 optional-label store for `Mistral Vibe (ACP)` (`vibe-acp`).
 *
 * Each named profile owns a private `0o700` (POSIX) / private NTFS ACL (Windows) `VIBE_HOME`
 * directory under `<homedir>/.vibe/opencodex-acp-profiles/<name>` with isolated XDG subdirectories,
 * keeping its sign-in state separate from `~/.vibe` and from every other provider.
 *
 * D18 Optional Label:
 * - Creating a profile with a blank/omitted label auto-assigns `account-2`, `account-3`, ...
 *   (`"default"` occupies slot 1).
 * - Display label precedence: CLI-reported real `identity` -> user `displayLabel` -> profile slug.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { withConfigMutationLockSync } from "../../config/mutation-lock";
import { quotePowerShell } from "../../lib/powershell-quote.mjs";
import { accountDisplayLabel } from "../../lib/privacy";
import { hardenSecretDir, windowsSecretAclApplies } from "../../lib/windows-secret-acl";
import { getConfigDir } from "../../config/paths";
import { readVibeAcpSettings, writeVibeAcpSettings } from "./settings";
import {
  AcpProfileError,
  createAcpProfileStore,
  ensurePrivateProfileDir,
  isPrivateDirectory,
  isPrivateNonEmptyFile,
  validAcpProfileName,
} from "../acp-core/profiles";

export { AcpProfileError as VibeProfileError, validAcpProfileName as validVibeProfileName };

export const VIBE_ACP_PROVIDER_ID = "mistral-vibe-acp";
export const VIBE_ACP_DISPLAY_NAME = "Mistral Vibe (ACP)";
export const VIBE_ACP_SELECTED_FILE = "vibe-acp-selected-account";
export const VIBE_ACP_PROFILES_META_FILE = "vibe-acp-profiles-meta.json";

export const MAX_LABEL_LEN = 64;
/**
 * Real Mistral Vibe file-backed credential markers under `$VIBE_HOME`.
 * `config.toml` and `auth_mechanism.json` are excluded because neither proves profile-local
 * credentials are present (API keys in the OS keyring still write `auth_mechanism.json`).
 */
const CREDENTIAL_MARKER_FILES = [
  "oidc_tokens.json",
  "oidc_tokens.sealed.json",
  "auth.json",
  "credentials.json",
  ".env",
] as const;

export interface VibeProfileMetadata {
  displayLabel?: string;
  identity?: string;
  updatedAt: number;
}

export type VibeProfileMetadataMap = Record<string, VibeProfileMetadata>;

export function vibeProfileRoot(home?: string): string {
  const envHome = process.platform === "win32"
    ? (process.env.USERPROFILE?.trim() || process.env.HOME?.trim())
    : process.env.HOME?.trim();
  const resolvedHome = home ?? (envHome && isAbsolute(envHome) ? envHome : homedir());
  return join(resolvedHome, ".vibe", "opencodex-acp-profiles");
}

/**
 * True when a named Vibe profile directory holds a private, non-empty Vibe config/auth file.
 * Inspects filesystem metadata only; Mistral Vibe owns and refreshes its own sign-in.
 */
export function signedInVibeProfile(profileDir: string): boolean {
  if (!isPrivateDirectory(profileDir)) return false;
  return CREDENTIAL_MARKER_FILES.some(file => isPrivateNonEmptyFile(join(profileDir, file)));
}

export const vibeProfileStore = createAcpProfileStore({
  providerId: VIBE_ACP_PROVIDER_ID,
  label: VIBE_ACP_DISPLAY_NAME,
  selectedFileName: VIBE_ACP_SELECTED_FILE,
  defaultRoot: () => vibeProfileRoot(),
  isSignedInProfile: signedInVibeProfile,
});

function sanitizeDisplayText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, MAX_LABEL_LEN);
}

const EMAIL_IDENTITY_RE = /^[^\s@]{1,64}@[^\s@]{1,128}\.[^\s@]{2,63}$/;
const HANDLE_IDENTITY_RE = /^@?[a-zA-Z0-9][a-zA-Z0-9._ -]{0,39}$/;
const OPAQUE_KEY_SHAPED_RE = /^[A-Za-z0-9_-]{24,}$/;

/**
 * Sanitize a CLI-reported account identity (email or short human handle), rejecting secret-shaped
 * or long opaque token/key strings.
 */
export function sanitizeVibeIdentity(value: unknown): string | undefined {
  const cleaned = sanitizeDisplayText(value);
  if (!cleaned) return undefined;
  if (/^(?:sk-|Bearer\s|eyJ[A-Za-z0-9_-]+\.|gh[pousr]_|xai-|ms-)/i.test(cleaned)) return undefined;
  if (EMAIL_IDENTITY_RE.test(cleaned)) return cleaned;
  if (OPAQUE_KEY_SHAPED_RE.test(cleaned)) return undefined;
  if (HANDLE_IDENTITY_RE.test(cleaned)) return cleaned;
  return undefined;
}

export function readVibeProfilesMeta(configDir = getConfigDir(), mode: "display" | "mutation" = "display"): VibeProfileMetadataMap {
  try {
    const raw = readFileSync(join(configDir, VIBE_ACP_PROFILES_META_FILE), "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid Vibe profile metadata.");
    const out: VibeProfileMetadataMap = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (key !== "default" && !validAcpProfileName(key)) continue;
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const rec = value as Record<string, unknown>;
      const displayLabel = sanitizeDisplayText(rec.displayLabel);
      const identity = sanitizeVibeIdentity(rec.identity);
      const updatedAt = typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0;
      if (displayLabel || identity) {
        out[key] = {
          ...(displayLabel ? { displayLabel } : {}),
          ...(identity ? { identity } : {}),
          updatedAt,
        };
      }
    }
    return out;
  } catch (error) {
    if (mode === "mutation" && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return {};
  }
}

function writeVibeProfilesMetaUnlocked(meta: VibeProfileMetadataMap, configDir: string): void {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const file = join(configDir, VIBE_ACP_PROFILES_META_FILE);
  const temp = `${file}.${randomUUID()}`;
  try {
    writeFileSync(temp, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function updateVibeProfileMeta(
  name: string,
  patch: { displayLabel?: string | null; identity?: string | null },
  configDir = getConfigDir(),
  now = Date.now(),
): VibeProfileMetadata | undefined {
  if (name !== "default" && !validAcpProfileName(name)) {
    throw new AcpProfileError(`Invalid ${VIBE_ACP_DISPLAY_NAME} account label.`);
  }
  return withConfigMutationLockSync(() => {
    const meta = readVibeProfilesMeta(configDir, "mutation");
    const current = meta[name];
    const displayLabel = patch.displayLabel === null
      ? undefined
      : patch.displayLabel !== undefined
        ? sanitizeDisplayText(patch.displayLabel)
        : current?.displayLabel;
    const identity = patch.identity === null
      ? undefined
      : patch.identity !== undefined
        ? sanitizeVibeIdentity(patch.identity)
        : current?.identity;
    if (!displayLabel && !identity) {
      delete meta[name];
      writeVibeProfilesMetaUnlocked(meta, configDir);
      return undefined;
    }
    const next: VibeProfileMetadata = {
      ...(displayLabel ? { displayLabel } : {}),
      ...(identity ? { identity } : {}),
      updatedAt: now,
    };
    meta[name] = next;
    writeVibeProfilesMetaUnlocked(meta, configDir);
    return next;
  }, configDir);
}

export function deleteVibeProfileMeta(name: string, configDir = getConfigDir()): void {
  withConfigMutationLockSync(() => {
    const meta = readVibeProfilesMeta(configDir, "mutation");
    if (!(name in meta)) return;
    delete meta[name];
    writeVibeProfilesMetaUnlocked(meta, configDir);
  }, configDir);
}

export function recordVibeProfileIdentity(
  name: string,
  identity: string,
  configDir = getConfigDir(),
  now = Date.now(),
): string | undefined {
  const sanitized = sanitizeVibeIdentity(identity);
  if (!sanitized) return undefined;
  const current = readVibeProfilesMeta(configDir)[name];
  if (current?.identity === sanitized) return sanitized;
  try {
    updateVibeProfileMeta(name, { identity: sanitized }, configDir, now);
  } catch {
    // Non-fatal: identity enrichment must never fail a live turn.
  }
  return sanitized;
}

/**
 * D18 display label resolution: CLI-reported identity -> optional user label -> profile slug.
 */
export function vibeDisplayText(value: string | undefined, maskEmails: boolean): string | undefined {
  return value && value.indexOf("@") > 0 ? accountDisplayLabel(value, maskEmails) : value;
}

export function vibeProfileDisplayLabel(name: string, meta?: VibeProfileMetadata, maskEmails = true): string {
  return vibeDisplayText(meta?.identity, maskEmails) || vibeDisplayText(meta?.displayLabel, maskEmails) || name;
}

function nextAutoProfileName(existing: ReadonlySet<string>): string {
  for (let n = 2; n < 10_000; n += 1) {
    const candidate = `account-${n}`;
    if (!existing.has(candidate)) return candidate;
  }
  throw new AcpProfileError(`Too many ${VIBE_ACP_DISPLAY_NAME} accounts configured.`);
}

function slugifyOptionalLabel(label: string): string | undefined {
  const lower = label.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").replace(/-{2,}/g, "-");
  if (!lower) return undefined;
  const candidate = lower.slice(0, 32).replace(/-+$/g, "");
  return validAcpProfileName(candidate) ? candidate : undefined;
}

export interface AllocatedVibeProfile {
  name: string;
  displayLabel?: string;
  autoAssigned: boolean;
}

/**
 * D18 optional-label allocator:
 * - Blank or omitted label auto-assigns `account-2`, `account-3`, ... (`default` is slot 1).
 * - Valid lowercase slug is used directly as `name`.
 * - Human label (e.g. `"Work Account"`) slugifies if free, else falls back to `account-N`, while
 *   keeping the human string as `displayLabel`.
 */
export function allocateVibeProfileName(
  label?: string,
  root = vibeProfileRoot(),
): AllocatedVibeProfile {
  const existing = new Set<string>(["default", ...vibeProfileStore.listProfiles(root)]);
  const cleaned = sanitizeDisplayText(label);
  if (!cleaned) {
    return { name: nextAutoProfileName(existing), autoAssigned: true };
  }
  if (validAcpProfileName(cleaned)) {
    if (existing.has(cleaned)) {
      throw new AcpProfileError(`${VIBE_ACP_DISPLAY_NAME} account "${cleaned}" already exists.`);
    }
    return { name: cleaned, autoAssigned: false };
  }
  // Profile identifiers also appear in paths and quota DTOs outside the masked label.
  const slug = label?.includes("@") ? undefined : slugifyOptionalLabel(cleaned);
  if (slug && !existing.has(slug)) {
    return { name: slug, displayLabel: cleaned, autoAssigned: false };
  }
  return { name: nextAutoProfileName(existing), displayLabel: cleaned, autoAssigned: true };
}

function profileGeneration(dir: string): string {
  const stat = lstatSync(dir, { bigint: true });
  return JSON.stringify([String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]);
}

export function isCurrentVibeProfile(spec: VibeProfileLaunchSpec): boolean {
  if (!spec.profileDir) return true;
  try {
    return isPrivateDirectory(spec.profileDir) && spec.profileKey === profileGeneration(spec.profileDir);
  } catch {
    return false;
  }
}

export interface VibeProfileLaunchSpec {
  name: string;
  profileKey: string;
  profileDir?: string;
  env: Record<string, string>;
}

/** Reserve the leaf with exclusive mkdir. Only the shared parent may already exist. */
export async function createVibeProfile(options: {
  label?: string;
  root?: string;
  configDir?: string;
} = {}): Promise<{ name: string; profileDir: string; displayLabel?: string; autoAssigned: boolean }> {
  const root = options.root ?? vibeProfileRoot();
  const configDir = options.configDir ?? getConfigDir();
  // Refuse an existing non-private root before the shared helper can change its mode.
  if (lstatSync(root, { throwIfNoEntry: false }) && !isPrivateDirectory(root)) {
    throw new AcpProfileError("The Vibe account directory must be private.");
  }
  await ensurePrivateProfileDir(root);
  return withConfigMutationLockSync(() => {
    const allocated = allocateVibeProfileName(options.label, root);
    const profileDir = join(root, allocated.name);
    try {
      mkdirSync(profileDir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new AcpProfileError("Vibe account already exists.");
      }
      throw error;
    }
    try {
      if (windowsSecretAclApplies()) hardenSecretDir(profileDir, { required: true });
      if (!isPrivateDirectory(profileDir)) throw new AcpProfileError("Could not secure the Vibe account directory.");
      // A previous removal may have detached the directory but failed to save
      // its cleanup. Never give that identity or pin to the new generation.
      clearDetachedVibeProfile(allocated.name, configDir);
      if (allocated.displayLabel) {
        updateVibeProfileMeta(allocated.name, { displayLabel: allocated.displayLabel }, configDir);
      }
      return { ...allocated, profileDir };
    } catch (error) {
      // Roll back only an empty reservation, never a directory another writer populated.
      try { rmdirSync(profileDir); } catch { /* retain the original error */ }
      throw error;
    }
  }, configDir);
}

/** Exact shell command to sign in an isolated named Vibe profile without touching the OS keyring. */
export function vibeProfileSignInCommand(profileDir: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    return `& { $homeBefore=$env:VIBE_HOME; $storeBefore=$env:VIBE_TOKEN_STORE; $keyringBefore=$env:VIBE_TEST_DISABLE_KEYRING; `
      + `try { $env:VIBE_HOME=${quotePowerShell(profileDir)}; $env:VIBE_TOKEN_STORE='file'; $env:VIBE_TEST_DISABLE_KEYRING='1'; vibe } `
      + `finally { $env:VIBE_HOME=$homeBefore; $env:VIBE_TOKEN_STORE=$storeBefore; $env:VIBE_TEST_DISABLE_KEYRING=$keyringBefore } }`;
  }
  const quoted = `'${profileDir.replaceAll("'", "'\\''")}'`;
  return `VIBE_HOME=${quoted} VIBE_TOKEN_STORE=file VIBE_TEST_DISABLE_KEYRING=1 vibe`;
}

/**
 * Make subdirectories inside a verified private directory owner-writable without following
 * symlinks and without changing file modes (unlinking on POSIX only requires directory write
 * permission, so hard-linked files are never modified).
 */
function makeDirsOwnerWritableNoFollow(rootPath: string): void {
  if (process.platform === "win32") return;
  if (!isPrivateDirectory(rootPath)) return;
  const stack: string[] = [rootPath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let curStat;
    try {
      curStat = lstatSync(current);
    } catch {
      continue;
    }
    if (curStat.isSymbolicLink() || !curStat.isDirectory()) continue;
    try {
      chmodSync(current, curStat.mode | 0o700);
    } catch { /* best effort */ }
    let entries: string[];
    try {
      entries = readdirSync(current);
    } catch {
      continue;
    }
    for (const entry of entries) {
      stack.push(join(current, entry));
    }
  }
}

/** Called under the mutation lock only after the old directory is known to be absent. */
function clearDetachedVibeProfile(name: string, configDir: string): void {
  try {
    deleteVibeProfileMeta(name, configDir);
  } finally {
    const settings = readVibeAcpSettings(configDir, "mutation");
    if (settings.pinnedProfile === name) {
      writeVibeAcpSettings({
        pinnedProfile: null,
        ...(settings.poolStrategy === "pinned" ? { poolStrategy: "sticky-cache" } : {}),
      }, configDir);
    }
  }
}

/** Remove a named profile (handling read-only Vibe subtrees and stale `.removing-*` dirs) and its metadata. */
export function removeVibeProfile(
  name: string,
  configDir = getConfigDir(),
  root = vibeProfileRoot(),
  onDetached?: () => void,
): void {
  if (!validAcpProfileName(name)) {
    throw new AcpProfileError(`Choose a named ${VIBE_ACP_DISPLAY_NAME} account to remove.`);
  }
  // Verify the profile root itself is a private directory (never a symlink) before mutating any mode.
  if (isPrivateDirectory(root)) {
    makeDirsOwnerWritableNoFollow(join(root, `.removing-${name}`));
    makeDirsOwnerWritableNoFollow(join(root, name));
  }
  vibeProfileStore.removeProfile(name, configDir, root, () => {
    try {
      clearDetachedVibeProfile(name, configDir);
    } finally {
      onDetached?.();
    }
  });
}

/** List all available Vibe profiles (`"default"` plus private named profiles). */
export function listVibeProfileNames(root = vibeProfileRoot()): string[] {
  try {
    return ["default", ...vibeProfileStore.listProfiles(root)];
  } catch {
    return ["default"];
  }
}

/**
 * Resolve isolated launch env and profile identity for `"default"` or a named Vibe profile.
 */
export function launchForVibeProfile(
  name: string,
  options: { root?: string; requireSignedIn?: boolean } = {},
): VibeProfileLaunchSpec {
  const root = options.root ?? vibeProfileRoot();
  const requireSignedIn = options.requireSignedIn ?? false;

  if (name === "default") {
    return {
      name: "default",
      profileKey: "default",
      env: {},
    };
  }
  if (!validAcpProfileName(name)) {
    throw new AcpProfileError(`Invalid ${VIBE_ACP_DISPLAY_NAME} account label.`);
  }
  const dir = join(root, name);
  if (!isPrivateDirectory(root) || !isPrivateDirectory(dir)) {
    throw new AcpProfileError(`Selected ${VIBE_ACP_DISPLAY_NAME} account "${name}" is unavailable.`);
  }
  if (requireSignedIn && !signedInVibeProfile(dir)) {
    throw new AcpProfileError(`Selected ${VIBE_ACP_DISPLAY_NAME} account "${name}" is signed out.`);
  }
  return {
    name,
    profileKey: profileGeneration(dir),
    profileDir: dir,
    env: { VIBE_HOME: dir },
  };
}
