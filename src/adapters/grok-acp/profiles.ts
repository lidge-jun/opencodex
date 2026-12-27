/**
 * Multi-profile directory isolation for `Grok Build (ACP)` (`grok-acp`).
 *
 * Each named profile owns a private `0o700` (POSIX) / private NTFS ACL (Windows) `GROK_HOME`
 * directory under `<homedir>/.grok/opencodex-acp-profiles/<name>`, completely isolating its
 * `auth.json`, `config.toml`, sessions, and `leader.sock` from other Grok Build profiles, from
 * the user's default `~/.grok`, and from all other Grok/xAI providers (`cursor`,
 * `grok-legacy-oauth`, `xai`).
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { getConfigDir } from "../../config/paths";
import {
  AcpProfileError,
  createAcpProfileStore,
  ensurePrivateProfileDir,
  isPrivateDirectory,
  isPrivateNonEmptyFile,
  validAcpProfileName,
} from "../acp-core/profiles";
import { GROK_ACP_DISPLAY_NAME, GROK_ACP_PROVIDER_ID } from "./metadata";

export { AcpProfileError as GrokProfileError, validAcpProfileName as validGrokProfileName };

export const GROK_ACP_SELECTED_FILE = "grok-acp-selected-account";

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
): Promise<string> {
  return ensurePrivateProfileDir(root, name);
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
