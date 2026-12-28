/**
 * Identity of a `Claude Code (SDK)` profile, on two axes that change independently:
 *
 * - The profile directory. A slug can be removed and created again, so the name and the path do not
 *   say whether two observations concern the same profile. The authority string does.
 * - The signed-in account. An operator can sign one profile into another account at any time, so
 *   quota and cooldown state is keyed by a hashed account key.
 */
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";

/** The part of a profile that says which directory it was resolved from. */
export interface ClaudeProfileInstance {
  readonly name: string;
  readonly isDefault: boolean;
  readonly configDir?: string;
  readonly authority: string;
}

/** Authority of a named profile: its scope and name plus the identity of the directory on disk. */
export function namedClaudeProfileAuthority(configDir: string, name: string, profileDir: string): string {
  const stat = lstatSync(profileDir, { bigint: true });
  return JSON.stringify([
    "claude-cli",
    configDir,
    name,
    String(stat.dev),
    String(stat.ino),
    String(stat.birthtimeNs),
  ]);
}

/**
 * Whether the directory this profile was resolved from is still the one at its path. False after a
 * removal, and after a removal followed by a new profile with the same name. The default sign-in
 * has no directory of its own to replace.
 */
export function isClaudeProfileCurrent(profile: ClaudeProfileInstance): boolean {
  if (profile.isDefault) return true;
  if (!profile.configDir) return false;
  try {
    const scope: unknown = JSON.parse(profile.authority);
    if (!Array.isArray(scope) || typeof scope[1] !== "string") return false;
    return namedClaudeProfileAuthority(scope[1], profile.name, profile.configDir) === profile.authority;
  } catch {
    return false;
  }
}

const ACCOUNT_KEY_RE = /^[0-9a-f]{64}$/;

/** Whether a saved identity names an account, as opposed to a placeholder for an unreadable sign-in. */
export function isClaudeAccountKey(identity: string): boolean {
  return ACCOUNT_KEY_RE.test(identity);
}

/** Hashed account key shared by usage admission, quota probing and pool cooldowns. */
export function computeCanonicalClaudeIdentityKey(
  accountUuid?: string,
  refreshToken?: string,
): string | undefined {
  const seed = accountUuid?.trim() || refreshToken?.trim();
  return seed ? createHash("sha256").update(seed).digest("hex") : undefined;
}
