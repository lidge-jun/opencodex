/**
 * Shared multi-profile directory isolation helper for ACP providers. Enforces strict profile label
 * validation, symlink refusal, private `0o700` (POSIX) / private NTFS ACL (Windows) directory
 * permissions, atomic selected-account persistence serialized under `withConfigMutationLockSync`, and
 * safe detach-before-delete removal.
 */
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { withConfigMutationLockSync } from "../../config/mutation-lock";
import { getConfigDir } from "../../config/paths";
import { hardenSecretDirAsync, windowsSecretAclApplies } from "../../lib/windows-secret-acl";

export class AcpProfileError extends Error {}

/** Atomically write a private `0o600` file inside a private `0o700` directory. */
export function writePrivateFileAtomic(dir: string, fileName: string, content: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = join(dir, fileName);
  const temporary = `${target}.${randomUUID()}`;
  try {
    writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Named profile labels: lowercase alphanumeric + hyphen, 1-32 chars, never `"default"`. */
export function validAcpProfileName(name: string): boolean {
  return /^[a-z][a-z0-9-]{0,31}$/.test(name) && name !== "default";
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
 * True when `dir` exists, is a real directory (not a symbolic link), and on POSIX is owned by the
 * current UID with no group/other permission bits (`(mode & 0o077) === 0`).
 */
export function isPrivateDirectory(dir: string): boolean {
  const stat = lstatSafe(dir);
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return false;
  if (typeof process.getuid === "function") {
    return stat.uid === process.getuid() && (stat.mode & 0o077) === 0;
  }
  return true;
}

/** True when `filePath` is a non-empty regular file (never a symlink) with private permissions on POSIX. */
export function isPrivateNonEmptyFile(filePath: string): boolean {
  const stat = lstatSafe(filePath);
  if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0) return false;
  if (typeof process.getuid === "function") {
    return stat.uid === process.getuid() && (stat.mode & 0o077) === 0;
  }
  return true;
}

async function ensureSinglePrivateDir(dir: string, label: string): Promise<void> {
  const existing = lstatSafe(dir);
  if (existing?.isSymbolicLink()) throw new AcpProfileError(`${label} must not be a symbolic link.`);
  if (existing && !existing.isDirectory()) throw new AcpProfileError(`${label} path is not a directory.`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (windowsSecretAclApplies()) {
    const acl = await hardenSecretDirAsync(dir, { required: true });
    if (!acl.ok) throw new AcpProfileError(`${label} could not be secured.`);
  } else {
    await chmod(dir, 0o700);
  }
  const verified = lstatSafe(dir);
  if (!verified || verified.isSymbolicLink() || !verified.isDirectory()) {
    throw new AcpProfileError(`${label} could not be verified.`);
  }
}

/**
 * Ensure a private `0o700` (or Windows ACL) profile directory exists at `<root>/<name>` (or `root`
 * itself when `name` is omitted), refusing symlinks at both levels.
 */
export async function ensurePrivateProfileDir(
  root: string,
  name?: string,
  options: { hardenRoot?: boolean } = {},
): Promise<string> {
  if (name !== undefined && !validAcpProfileName(name)) {
    throw new AcpProfileError(`Invalid ACP profile name "${name}".`);
  }
  if (options.hardenRoot === false) {
    const rootStat = lstatSafe(root);
    if (rootStat?.isSymbolicLink()) throw new AcpProfileError("ACP profile root directory must not be a symbolic link.");
    if (rootStat && !rootStat.isDirectory()) throw new AcpProfileError("ACP profile root path is not a directory.");
  } else {
    await ensureSinglePrivateDir(root, "ACP profile root directory");
  }
  if (name === undefined) return root;
  const target = join(root, name);
  await ensureSinglePrivateDir(target, `ACP profile directory "${name}"`);
  return target;
}

export interface AcpProfileStoreOptions {
  /** Provider identifier embedded in catalog authority scopes (e.g., `"grok-acp"`). */
  providerId: string;
  /** Human-readable provider label for error messages (e.g., `"Grok Build (ACP)"`). */
  label: string;
  /** Filename under `configDir` storing the currently selected profile name. */
  selectedFileName: string;
  /** Default profile root directory on disk. */
  defaultRoot: () => string;
  isSignedInProfile: (profileDir: string) => boolean;
}

export interface AcpCatalogSelection {
  name: string;
  authority: string;
}

export interface AcpProfileStore {
  profileRoot(): string;
  listProfiles(root?: string): string[];
  listSignedInProfiles(root?: string): string[];
  selectedName(configDir?: string): string;
  selectProfile(name: string, configDir?: string, root?: string, requireSignedIn?: boolean): void;
  ensureProfile(name: string, root?: string): Promise<string>;
  /** Runs idempotent cleanup under the mutation lock after rename or when already absent. */
  removeProfile(name: string, configDir?: string, root?: string, onDetached?: () => void): void;
  catalogSelection(configDir?: string, root?: string, requireSignedIn?: boolean): AcpCatalogSelection | undefined;
}

function removeProfileDirLocked(
  options: AcpProfileStoreOptions,
  name: string,
  configDir: string,
  root: string,
  selectedName: (dir?: string) => string,
  onDetached?: () => void,
): void {
  if (!lstatSafe(root)) return onDetached?.();
  if (!isPrivateDirectory(root)) throw new AcpProfileError(`The ${options.label} account directory must be private.`);
  const dir = join(root, name);
  const retired = join(root, `.removing-${name}`);
  if (lstatSafe(retired)) rmSync(retired, { recursive: true, force: true });
  if (!lstatSafe(dir)) return onDetached?.();
  if (!isPrivateDirectory(dir)) throw new AcpProfileError(`Unknown ${options.label} account.`);
  const wasActive = selectedName(configDir) === name;
  if (wasActive) writePrivateFileAtomic(configDir, options.selectedFileName, "default\n");
  try {
    renameSync(dir, retired);
  } catch (error) {
    if (wasActive && isPrivateDirectory(dir)) writePrivateFileAtomic(configDir, options.selectedFileName, `${name}\n`);
    throw error;
  }
  try {
    onDetached?.();
  } finally {
    rmSync(retired, { recursive: true, force: true });
  }
}

function readCatalogSelection(
  options: AcpProfileStoreOptions,
  selectedName: (dir?: string) => string,
  configDir: string,
  root: string,
  requireSignedIn: boolean,
): AcpCatalogSelection | undefined {
  try {
    const name = selectedName(configDir);
    const scope = [options.providerId, configDir, name];
    if (name !== "default") {
      const dir = join(root, name);
      if (!isPrivateDirectory(root) || !isPrivateDirectory(dir)) return undefined;
      if (requireSignedIn && !options.isSignedInProfile(dir)) return undefined;
      const stat = lstatSync(dir, { bigint: true });
      scope.push(String(stat.dev), String(stat.ino), String(stat.birthtimeNs));
    }
    return { name, authority: JSON.stringify(scope) };
  } catch {
    return undefined;
  }
}

export function createAcpProfileStore(options: AcpProfileStoreOptions): AcpProfileStore {
  const listAll = (root = options.defaultRoot()): string[] => {
    if (!lstatSafe(root)) return [];
    if (!isPrivateDirectory(root)) throw new AcpProfileError(`The ${options.label} account directory must be private.`);
    return readdirSync(root)
      .filter(name => validAcpProfileName(name) && isPrivateDirectory(join(root, name)))
      .sort();
  };

  const listSignedIn = (root = options.defaultRoot()): string[] =>
    listAll(root).filter(name => options.isSignedInProfile(join(root, name)));

  const selectedName = (configDir = getConfigDir()): string => {
    try {
      const name = readFileSync(join(configDir, options.selectedFileName), "utf8").trim();
      if (name === "default" || validAcpProfileName(name)) return name;
      throw new AcpProfileError(`Invalid ${options.label} account selection.`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "default";
      throw error;
    }
  };

  return {
    profileRoot: () => options.defaultRoot(),
    listProfiles: listAll,
    listSignedInProfiles: listSignedIn,
    selectedName,
    selectProfile(name: string, configDir = getConfigDir(), root = options.defaultRoot(), requireSignedIn = true): void {
      withConfigMutationLockSync(() => {
        if (name !== "default") {
          if (!validAcpProfileName(name)) throw new AcpProfileError(`Invalid ${options.label} account label.`);
          const available = requireSignedIn ? listSignedIn(root) : listAll(root);
          if (!available.includes(name)) throw new AcpProfileError(`Unknown or signed-out ${options.label} account.`);
        }
        writePrivateFileAtomic(configDir, options.selectedFileName, `${name}\n`);
      }, configDir);
    },
    ensureProfile: (name: string, root = options.defaultRoot()) => ensurePrivateProfileDir(root, name),
    removeProfile(name: string, configDir = getConfigDir(), root = options.defaultRoot(), onDetached?: () => void): void {
      if (!validAcpProfileName(name)) throw new AcpProfileError(`Choose a named ${options.label} account to remove.`);
      withConfigMutationLockSync(() => removeProfileDirLocked(options, name, configDir, root, selectedName, onDetached), configDir);
    },
    catalogSelection: (configDir = getConfigDir(), root = options.defaultRoot(), requireSignedIn = true) =>
      readCatalogSelection(options, selectedName, configDir, root, requireSignedIn),
  };
}
