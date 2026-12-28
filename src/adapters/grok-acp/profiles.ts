/**
 * Multi-profile directory isolation for `Grok Build (ACP)` (`grok-acp`).
 *
 * Each named profile owns a private `0o700` (POSIX) / private NTFS ACL (Windows) `GROK_HOME`
 * directory under `<homedir>/.grok/opencodex-acp-profiles/<name>`, completely isolating its
 * `auth.json`, `config.toml`, sessions, and `leader.sock` from other Grok Build profiles, from
 * the user's default `~/.grok`, and from all other Grok/xAI providers (`cursor`,
 * `grok-legacy-oauth`, `xai`).
 */
import { randomUUID } from "node:crypto";
import { lstatSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { withConfigMutationLockSync } from "../../config/mutation-lock";
import { getConfigDir } from "../../config/paths";
import {
  AcpProfileError,
  ProfileLabelError,
  createAcpProfileStore,
  deleteProfileMetadataUnlocked,
  ensurePrivateProfileDir,
  isPrivateDirectory,
  isPrivateNonEmptyFile,
  normalizeOptionalProfileLabel,
  readProfileMetadataMap,
  updateProfileMetadataEntry,
  validAcpProfileName,
  type ProfileMetadataEntry,
} from "../acp-core/index";
import { GROK_ACP_DISPLAY_NAME, GROK_ACP_PROVIDER_ID } from "./metadata";

export { AcpProfileError as GrokProfileError, ProfileLabelError, validAcpProfileName as validGrokProfileName };

export const GROK_ACP_SELECTED_FILE = "grok-acp-selected-account";
const GROK_ACP_PROFILE_METADATA_FILE = "grok-acp-profile-meta.json";

export function grokProfileRoot(home = homedir()): string {
  return join(home, ".grok", "opencodex-acp-profiles");
}

/**
 * Check whether a named Grok Build profile directory holds a private, non-empty `auth.json`.
 * Inspects filesystem metadata only; Grok Build CLI owns and refreshes the credential.
 */
export function signedInGrokProfile(profileDir: string): boolean {
  if (!isPrivateDirectory(profileDir)) return false;
  return isPrivateNonEmptyFile(join(profileDir, "auth.json"));
}

export const grokProfileStore = createAcpProfileStore({
  providerId: GROK_ACP_PROVIDER_ID,
  label: GROK_ACP_DISPLAY_NAME,
  selectedFileName: GROK_ACP_SELECTED_FILE,
  defaultRoot: () => grokProfileRoot(),
  isSignedInProfile: signedInGrokProfile,
});

export interface GrokProfileLaunchSpec {
  name: string;
  profileKey: string;
  profileDir?: string;
  leaderSocket?: string;
  env: Record<string, string>;
}

/** Create or verify a named private `GROK_HOME` profile directory before `grok login`. */
export async function prepareGrokProfileDir(
  name: string,
  root = grokProfileRoot(),
  configDir = getConfigDir(),
): Promise<string> {
  const dir = join(root, name);
  const existed = Boolean(lstatSync(dir, { throwIfNoEntry: false }));
  const created = await ensurePrivateProfileDir(root, name);
  if (!existed) {
    withConfigMutationLockSync(() => {
      deleteProfileMetadataUnlocked(GROK_ACP_PROFILE_METADATA_FILE, name, configDir);
    }, configDir);
  }
  return created;
}

/**
 * Resolve isolated launch env and profile identity for `"default"` or a named Grok Build profile.
 * When `requireSignedIn` is true (default), named profiles must have a private `auth.json`.
 */
export function launchForGrokProfile(
  name: string,
  options: { root?: string; requireSignedIn?: boolean } = {},
): GrokProfileLaunchSpec {
  const root = options.root ?? grokProfileRoot();
  const requireSignedIn = options.requireSignedIn ?? true;

  if (name === "default") {
    return {
      name: "default",
      profileKey: "default",
      env: {},
    };
  }
  if (!validAcpProfileName(name)) {
    throw new AcpProfileError(`Invalid ${GROK_ACP_DISPLAY_NAME} account label.`);
  }
  const dir = join(root, name);
  if (!isPrivateDirectory(root) || !isPrivateDirectory(dir)) {
    throw new AcpProfileError(`Selected ${GROK_ACP_DISPLAY_NAME} account "${name}" is unavailable.`);
  }
  if (requireSignedIn && !signedInGrokProfile(dir)) {
    throw new AcpProfileError(`Selected ${GROK_ACP_DISPLAY_NAME} account "${name}" is signed out.`);
  }
  return {
    name,
    profileKey: `profile:${name}:${dir}`,
    profileDir: dir,
    leaderSocket: join(dir, "leader.sock"),
    env: { GROK_HOME: dir },
  };
}

export function selectedGrokProfileLaunch(
  options: { configDir?: string; root?: string; requireSignedIn?: boolean } = {},
): GrokProfileLaunchSpec {
  const name = grokProfileStore.selectedName(options.configDir ?? getConfigDir());
  return launchForGrokProfile(name, {
    root: options.root,
    requireSignedIn: options.requireSignedIn,
  });
}

/** Read persisted D18 optional user labels for Grok Build (ACP) profiles (including `"default"`). */
export function readGrokProfileMetadata(
  configDir = getConfigDir(),
): Record<string, ProfileMetadataEntry> {
  return readProfileMetadataMap(GROK_ACP_PROFILE_METADATA_FILE, configDir);
}

/** Set or clear an optional display label (D18) for `"default"` or an existing named Grok profile. */
export function setGrokProfileLabel(
  name: string,
  label: unknown,
  options: { configDir?: string; root?: string } = {},
): ProfileMetadataEntry | undefined {
  const root = options.root ?? grokProfileRoot();
  if (name !== "default") {
    if (!validAcpProfileName(name)) {
      throw new AcpProfileError(`Invalid ${GROK_ACP_DISPLAY_NAME} account name.`);
    }
    if (!grokProfileStore.listProfiles(root).includes(name)) {
      throw new AcpProfileError(`Unknown ${GROK_ACP_DISPLAY_NAME} account "${name}".`);
    }
  }
  const normalized = normalizeOptionalProfileLabel(label);
  const configDir = options.configDir ?? getConfigDir();
  return updateProfileMetadataEntry(GROK_ACP_PROFILE_METADATA_FILE, name, current => {
    const next: ProfileMetadataEntry = { ...(current ?? {}) };
    if (normalized) next.label = normalized;
    else delete next.label;
    return Object.keys(next).length > 0 ? next : undefined;
  }, configDir);
}

/**
 * Remove a named Grok Build profile and clear its selection and D18 metadata under one config
 * mutation lock (recovering cleanly if the profile directory or selection file is already absent/corrupt).
 */
export function removeGrokProfile(
  name: string,
  options: { configDir?: string; root?: string } = {},
): void {
  if (!validAcpProfileName(name)) {
    throw new AcpProfileError(`Invalid ${GROK_ACP_DISPLAY_NAME} account name.`);
  }
  const configDir = options.configDir ?? getConfigDir();
  const root = options.root ?? grokProfileRoot();
  const selectedFile = join(configDir, GROK_ACP_SELECTED_FILE);

  withConfigMutationLockSync(() => {
    const clearSelectionIfNeeded = (): boolean => {
      try {
        const selected = grokProfileStore.selectedName(configDir);
        if (selected === name) {
          rmSync(selectedFile, { force: true });
          return true;
        }
        return false;
      } catch {
        rmSync(selectedFile, { force: true });
        return false;
      }
    };

    const dir = join(root, name);
    const hasRoot = Boolean(lstatSync(root, { throwIfNoEntry: false }));
    const hasDir = hasRoot && Boolean(lstatSync(dir, { throwIfNoEntry: false }));
    if (!hasRoot || !hasDir) {
      clearSelectionIfNeeded();
      deleteProfileMetadataUnlocked(GROK_ACP_PROFILE_METADATA_FILE, name, configDir);
      return;
    }
    if (!isPrivateDirectory(root) || !isPrivateDirectory(dir)) {
      throw new AcpProfileError(`The ${GROK_ACP_DISPLAY_NAME} account directory must be private.`);
    }

    const retired = join(root, `.removing-${name}-${randomUUID().slice(0, 8)}`);
    const wasSelected = clearSelectionIfNeeded();
    try {
      renameSync(dir, retired);
    } catch (error) {
      if (wasSelected) {
        const temp = `${selectedFile}.${randomUUID()}`;
        try {
          writeFileSync(temp, `${name}\n`, { mode: 0o600, flag: "wx" });
          renameSync(temp, selectedFile);
        } finally {
          rmSync(temp, { force: true });
        }
      }
      throw error;
    }
    try {
      deleteProfileMetadataUnlocked(GROK_ACP_PROFILE_METADATA_FILE, name, configDir);
    } finally {
      rmSync(retired, { recursive: true, force: true });
    }
  }, configDir);
}
