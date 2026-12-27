import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { withConfigMutationLockSync } from "../../config/mutation-lock";
import { getConfigDir } from "../../config/paths";
export { validProfileName } from "./profile-name";
import { validProfileName } from "./profile-name";
import { parseAgyVersion, versionAtLeast } from "./binary";

export function profileRoot(): string {
  return join(homedir(), ".gemini", "opencodex-acp-profiles");
}

export function requireProfileVersion(version: string): void {
  if (!versionAtLeast(parseAgyVersion(version) ?? [], [1, 5, 18])) {
    throw new Error("Named Antigravity accounts require agy 1.5.18 or later.");
  }
}

export function profileLaunch(dir: string) {
  return {
    args: ["--gemini-dir", dir, "--app-data-dir", "antigravity-cli"],
    env: { GEMINI_HOME: dir, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" },
  };
}

function privateDirectory(dir: string): boolean {
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  return !!stat?.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;
}

// agy owns and refreshes the credential. Check only filesystem metadata.
export function signedInProfile(dir: string): boolean {
  const data = join(dir, "antigravity-cli");
  if (!privateDirectory(dir) || !lstatSync(data, { throwIfNoEntry: false })?.isDirectory()) return false;
  const file = lstatSync(join(data, "antigravity-oauth-token"), { throwIfNoEntry: false });
  return !!file?.isFile() && file.size > 0 && file.uid === process.getuid?.() && (file.mode & 0o077) === 0;
}

export function profileNames(root: string): string[] {
  return registeredProfileNames(root).filter(name => signedInProfile(join(root, name)));
}

/** A private profile the CLI has used. It keeps its label when the CLI signs out and drops the credential. */
export function registeredProfile(dir: string): boolean {
  return privateDirectory(dir) && !!lstatSync(join(dir, "antigravity-cli"), { throwIfNoEntry: false })?.isDirectory();
}

/** Every named account, signed in or not. */
export function registeredProfileNames(root: string): string[] {
  if (!lstatSync(root, { throwIfNoEntry: false })) return [];
  if (!privateDirectory(root)) throw new Error("The Antigravity account directory must be private.");
  return readdirSync(root).filter(name => validProfileName(name) && registeredProfile(join(root, name))).sort();
}

/** First free `account-N` label. The CLI's default login is the first account, so numbering starts at 2. */
export function nextProfileName(root: string, taken: (name: string) => boolean = () => false): string {
  for (let number = 2; ; number++) {
    const name = "account-" + number;
    // A directory without CLI data is not listed, but it still holds its label.
    if (!taken(name) && !lstatSync(join(root, name), { throwIfNoEntry: false })) return name;
  }
}

const selectedFile = "agy-acp-selected-account";
export function selectedName(config = getConfigDir()): string {
  try {
    const name = readFileSync(join(config, selectedFile), "utf8").trim();
    if (name === "default" || validProfileName(name)) return name;
    throw new Error("Invalid Antigravity account selection.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "default";
    throw error;
  }
}

/** Changes every time an account is selected, including when the same one is selected again. */
export function selectionRevision(config = getConfigDir()): string {
  const file = lstatSync(join(config, selectedFile), { bigint: true, throwIfNoEntry: false });
  return file ? [file.ino, file.mtimeNs, file.ctimeNs].join(":") : "none";
}

/** Rewritten after every completed sign-in to an existing label. A named label keeps it with its data. */
export const loginMarkerFile = (name: string, root: string): string =>
  name === "default" ? join(root, ".default-login") : join(root, name, ".opencodex-login");

/** The sign-in in progress for one label, see ./relogin.ts. */
export const reloginTicketFile = (name: string, root: string): string => join(root, ".relogin-" + name);

/** Changes when someone signs in to an existing label again; undefined when that never happened. */
export function loginRevision(name: string, root = profileRoot()): string | undefined {
  const file = lstatSync(loginMarkerFile(name, root), { bigint: true, throwIfNoEntry: false });
  return file && [file.ino, file.mtimeNs].join(":");
}

/**
 * Identity of one account's login; undefined when signed out. Deleting a label and registering it again, or signing
 * in to it again, gives a new one, so readings, cooldowns and signed-out marks of the old login no longer apply.
 */
export function agyAccountAuthority(name: string, config = getConfigDir(), root = profileRoot()): string | undefined {
  try {
    const scope = ["agy-acp", config, name];
    if (name !== "default") {
      const dir = join(root, name);
      if (!privateDirectory(root) || !signedInProfile(dir)) return undefined;
      const stat = lstatSync(dir, { bigint: true });
      scope.push(String(stat.dev), String(stat.ino), String(stat.birthtimeNs));
    }
    const revision = loginRevision(name, root);
    if (revision) scope.push(revision);
    return JSON.stringify(scope);
  }
  catch { return undefined; }
}

export function agyCatalogSelection(config = getConfigDir(), root = profileRoot()) {
  try {
    const name = selectedName(config), authority = agyAccountAuthority(name, config, root);
    return authority === undefined ? undefined : { name, authority };
  }
  catch { return undefined; }
}

export function selectProfile(name: string, config: string, root: string): void {
  withConfigMutationLockSync(() => {
    if (name !== "default" && !profileNames(root).includes(name)) throw new Error("Unknown or signed-out Antigravity account.");
    writeSelected(name, config);
  }, config);
}

/** Only a registered private profile can be removed. Detach its directory before erasing it. */
export function removeProfile(name: string, config: string, root: string): void {
  if (!validProfileName(name)) throw new Error("Choose a named Antigravity account to remove.");
  withConfigMutationLockSync(() => {
    if (!lstatSync(root, { throwIfNoEntry: false })) return;
    if (!privateDirectory(root)) throw new Error("The Antigravity account directory must be private.");
    const dir = join(root, name);
    const retired = join(root, ".removing-" + name);
    // Without its ticket, a sign-in still open for this label is discarded when it finishes.
    rmSync(reloginTicketFile(name, root), { force: true });
    if (lstatSync(retired, { throwIfNoEntry: false })) {
      rmSync(retired, { recursive: true, force: true });
    }
    if (!lstatSync(dir, { throwIfNoEntry: false })) return;
    if (!registeredProfile(dir)) throw new Error("Unknown Antigravity account.");
    const active = selectedName(config) === name;
    if (active) writeSelected("default", config);
    try { renameSync(dir, retired); }
    catch (error) {
      if (active && registeredProfile(dir)) writeSelected(name, config);
      throw error;
    }
    rmSync(retired, { recursive: true, force: true });
  }, config);
}

function writeSelected(name: string, config: string): void {
  mkdirSync(config, { recursive: true, mode: 0o700 });
  const file = join(config, selectedFile);
  const temporary = file + "." + randomUUID();
  try {
    writeFileSync(temporary, name + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Launch options of the selected account, for discovery. Turns choose their account in ./pool.ts. */
export function selectedLaunch(version: string, config = getConfigDir(), root = profileRoot()) {
  return launchForProfile(selectedName(config), version, root);
}

export function launchForProfile(name: string, version: string, root = profileRoot()) {
  if (name === "default") return { args: [], env: {} };
  if (!validProfileName(name)) throw new Error("Invalid Antigravity account label.");
  requireProfileVersion(version);
  return profileLaunch(namedProfileDir(name, root));
}

/** The private directory of a signed-in named account. */
export function namedProfileDir(name: string, root = profileRoot()): string {
  const dir = join(root, name);
  if (!validProfileName(name) || !privateDirectory(root) || !signedInProfile(dir)) throw new Error("Selected Antigravity account is unavailable.");
  return dir;
}
