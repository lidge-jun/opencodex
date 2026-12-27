/**
 * The macOS Keychain item Claude Code keeps for one isolated `CLAUDE_CONFIG_DIR`.
 *
 * Its service name is derived from the directory path alone, so it outlives the directory: a new
 * profile at the same path would read the previous account's credential. Profile creation and
 * removal both delete it.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { isTestHomeGuardArmed } from "../../lib/test-home-guard";

const KEYCHAIN_DELETE_TIMEOUT_MS = 5_000;
/** `security` exit code for errSecItemNotFound. */
const KEYCHAIN_ITEM_NOT_FOUND = 44;
/** One service can hold an item per macOS account name. */
const MAX_ITEMS_PER_SERVICE = 8;

export type KeychainDeleteOutcome = "deleted" | "absent" | "failed";

export class ClaudeKeychainRemovalError extends Error {
  constructor(service: string) {
    super(
      `The saved Claude Code sign-in "${service}" could not be deleted from the macOS Keychain. `
      + "Unlock the login keychain, or delete that item in Keychain Access, then try again.",
    );
    this.name = "ClaudeKeychainRemovalError";
  }
}

/**
 * Exact macOS Keychain service name Claude Code uses for an isolated `CLAUDE_CONFIG_DIR`.
 * Never returns the unsuffixed default `"Claude Code-credentials"` item.
 */
export function claudeConfigDirKeychainService(configDir: string): string {
  const hash = createHash("sha256").update(configDir).digest("hex").slice(0, 8);
  return `Claude Code-credentials-${hash}`;
}

/** Delete one item. A blocked `security` child is left alone, because killing it can wedge the Keychain. */
function deleteKeychainItem(service: string): Promise<KeychainDeleteOutcome> {
  return new Promise(resolve => {
    const child = spawn("security", ["delete-generic-password", "-s", service], { stdio: "ignore" });
    const timer = setTimeout(() => {
      child.unref();
      resolve("failed");
    }, KEYCHAIN_DELETE_TIMEOUT_MS);
    const finish = (outcome: KeychainDeleteOutcome): void => {
      clearTimeout(timer);
      resolve(outcome);
    };
    child.once("error", () => finish("failed"));
    child.once("close", code => {
      finish(code === 0 ? "deleted" : code === KEYCHAIN_ITEM_NOT_FOUND ? "absent" : "failed");
    });
  });
}

/** Delete every Keychain item saved for this profile directory. A no-op outside macOS. */
export async function deleteNamedProfileKeychainItems(
  profileDir: string,
  options: {
    platform?: NodeJS.Platform;
    deleteService?: (service: string) => Promise<KeychainDeleteOutcome>;
  } = {},
): Promise<void> {
  if ((options.platform ?? process.platform) !== "darwin") return;
  // A test process never touches the operator's Keychain.
  if (!options.deleteService && isTestHomeGuardArmed()) return;
  const deleteService = options.deleteService ?? deleteKeychainItem;
  const service = claudeConfigDirKeychainService(profileDir);
  for (let i = 0; i < MAX_ITEMS_PER_SERVICE; i++) {
    const outcome = await deleteService(service);
    if (outcome === "absent") return;
    if (outcome === "failed") break;
  }
  throw new ClaudeKeychainRemovalError(service);
}
