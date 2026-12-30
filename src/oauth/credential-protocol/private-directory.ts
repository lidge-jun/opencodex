import { chmodSync, existsSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { hardenConfigDir } from "../../config";
import { recordOwnedConfigPath } from "../../lib/config-ownership";
import { flushDirectoryToDisk } from "../../lib/durable-sync";
import { assertNotRealHomeUnderTest } from "../../lib/test-home-guard";
import { hardenSecretDir, windowsSecretAclApplies } from "../../lib/windows-secret-acl";

/** The OpenCodex home, created owner-only when it is missing. */
export function preparePrivateHome(home: string): void {
  assertNotRealHomeUnderTest(home);
  if (!existsSync(home)) mkdirSync(home, { recursive: true, mode: 0o700 });
  hardenConfigDir();
}

/** An owner-only directory below the home, listed for uninstall. A link in its place is refused. */
export function preparePrivateDirectory(home: string, name: string): string {
  preparePrivateHome(home);
  const directory = join(home, name);
  if (!existsSync(directory)) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    flushDirectoryToDisk(home);
  }
  const entry = lstatSync(directory);
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error(name + " is not a private directory");
  if (windowsSecretAclApplies()) hardenSecretDir(directory, { required: true });
  else chmodSync(directory, 0o700);
  recordOwnedConfigPath(home, directory);
  return directory;
}
