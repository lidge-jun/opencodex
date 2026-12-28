/**
 * Process-local cooldown health store for generic OAuth multi-account failover.
 *
 * Kept as a leaf module so `src/oauth/health.ts` and `src/providers/account-pool/unified-pool-contract.ts`
 * can read live generic OAuth cooldowns without importing `src/oauth/generic-account-failover.ts`
 * (which imports `./index`, creating a cycle back through `./health`).
 */
import { createHash } from "node:crypto";
import { sweepExpiredOnWrite } from "../lib/state-store-sweeper";
import type { QuotaModelFamily } from "./account-quota-rank";
import { oauthCredentialSlot } from "./credential-siblings";
import { credentialGeneration, getAccountSet } from "./store";
import type { ProviderAccount } from "./types";

export type GenericAccountCooldownSource = "retry-after" | "default" | "kiro-suspension" | "auth";

export interface GenericAccountHealthEntry {
  cooldownUntil: number;
  cooldownSource: GenericAccountCooldownSource;
  identity?: string;
}

/** Process-local, like the Anthropic pool's: a restart is allowed to forget a cooldown. */
const health = new Map<string, GenericAccountHealthEntry>();
// A manual clear also retires retained Muse request-log evidence, even for a singleton
// with no generic rotation entry. A later request can establish a fresh hold.
const museClearedAt = new Map<string, number>();

export function museCooldownClearedAt(accountId: string): number | undefined {
  return museClearedAt.get(accountId);
}

/** Pure credential identity hash used to fence persisted/in-memory Kiro account evidence. */
export function kiroEvidenceIdentity(account: ProviderAccount): string {
  const cred = account.credential;
  return createHash("sha256").update(JSON.stringify([
    account.id, account.loginId ?? String(account.addedAt ?? ""),
    cred.accountId ?? cred.email ?? "", cred.kiro?.profileArn ?? "",
    cred.kiro?.clientId ?? "",
  ])).digest("hex");
}

// Keyed by the login slot: rows that share one login (Kimi and Kimi (Responses)) share each
// account's health, so a cooldown earned through one row is honored by the other.
export function genericHealthKey(provider: string, accountId: string, family?: QuotaModelFamily): string {
  const slot = oauthCredentialSlot(provider);
  return family ? `${slot}\u0000${accountId}\u0000${family}` : `${slot}\u0000${accountId}`;
}

export function getGenericAccountHealthEntry(
  provider: string,
  accountId: string,
  family?: QuotaModelFamily,
): GenericAccountHealthEntry | undefined {
  return health.get(genericHealthKey(provider, accountId, family));
}

export function setGenericAccountHealthEntry(
  provider: string,
  accountId: string,
  entry: GenericAccountHealthEntry,
  family?: QuotaModelFamily,
  now = Date.now(),
): void {
  health.set(genericHealthKey(provider, accountId, family), entry);
  sweepExpiredOnWrite(now);
}

export function isGenericAccountCooled(
  provider: string,
  accountId: string,
  now: number,
  family?: QuotaModelFamily,
): boolean {
  const key = genericHealthKey(provider, accountId, family);
  const entry = health.get(key);
  if (!entry) return false;
  if (provider === "google-antigravity" && entry.cooldownSource === "auth") {
    const live = getAccountSet(provider)?.accounts.find(row => row.id === accountId);
    if (!live || entry.identity !== credentialGeneration(live.credential)) {
      health.delete(key);
      return false;
    }
  }
  if (provider === "kiro" && entry.cooldownSource === "kiro-suspension") {
    const live = getAccountSet("kiro")?.accounts.find(row => row.id === accountId);
    if (!live || entry.identity !== kiroEvidenceIdentity(live)) {
      health.delete(key);
      return false;
    }
  }
  if (entry.cooldownUntil <= now) {
    health.delete(key);
    return false;
  }
  return true;
}

/** Account-wide cooldown expiry for diagnostics, or null when the account is not cooled. */
export function genericAccountCooldownUntil(provider: string, accountId: string, now = Date.now()): number | null {
  if (!isGenericAccountCooled(provider, accountId, now)) return null;
  return health.get(genericHealthKey(provider, accountId))?.cooldownUntil ?? null;
}

/** Account-wide cooldown snapshot for health/circuit projection, or null when not cooled. */
export function genericAccountCooldownSnapshot(
  provider: string,
  accountId: string,
  now = Date.now(),
): { cooldownUntil: number; cooldownSource: GenericAccountCooldownSource } | null {
  if (!isGenericAccountCooled(provider, accountId, now)) return null;
  const entry = health.get(genericHealthKey(provider, accountId));
  return entry ? { cooldownUntil: entry.cooldownUntil, cooldownSource: entry.cooldownSource } : null;
}

/**
 * Effective cooldown snapshot including family-scoped holds (e.g. Antigravity `gem`/`cla`).
 * Returns `scope: "account"` for an account-wide hold, or `scope: "family"` when only
 * one or more quota families are cooled, or `null` when no live cooldown exists.
 */
export function genericAccountEffectiveCooldownSnapshot(
  provider: string,
  accountId: string,
  now = Date.now(),
  observedResetAt?: number,
): { cooldownUntil: number; cooldownSource: GenericAccountCooldownSource | "observed-rate-limit"; scope: "account" | "family" } | null {
  const accountWide = genericAccountCooldownSnapshot(provider, accountId, now);
  // A retained Muse 429 is account-wide. Never persist it or shorten a longer live hold.
  if (observedResetAt !== undefined && Number.isFinite(observedResetAt) && observedResetAt > (accountWide?.cooldownUntil ?? now)) {
    return { cooldownUntil: observedResetAt, cooldownSource: "observed-rate-limit", scope: "account" };
  }
  if (accountWide) return { ...accountWide, scope: "account" };
  const barePrefix = `${genericHealthKey(provider, accountId)}\u0000`;
  let latest: { cooldownUntil: number; cooldownSource: GenericAccountCooldownSource } | null = null;
  for (const key of [...health.keys()]) {
    if (!key.startsWith(barePrefix)) continue;
    const family = key.slice(barePrefix.length) as QuotaModelFamily;
    if (!isGenericAccountCooled(provider, accountId, now, family)) continue;
    const entry = health.get(key);
    if (!entry) continue;
    if (!latest || entry.cooldownUntil > latest.cooldownUntil) {
      latest = { cooldownUntil: entry.cooldownUntil, cooldownSource: entry.cooldownSource };
    }
  }
  return latest ? { ...latest, scope: "family" } : null;
}

/** Remove all cooldown holds (account-wide and family-scoped) for one generic OAuth account. */
export function deleteGenericAccountCooldownEntries(providerName: string, accountId: string): boolean {
  const bare = genericHealthKey(providerName, accountId);
  if (providerName === "meta-muse") {
    const ids = new Set(getAccountSet(providerName)?.accounts.map(account => account.id));
    for (const id of museClearedAt.keys()) if (!ids.has(id)) museClearedAt.delete(id);
    if (ids.has(accountId)) museClearedAt.set(accountId, Date.now());
  }
  let cleared = false;
  for (const key of [...health.keys()]) {
    if (key !== bare && !key.startsWith(`${bare}\u0000`)) continue;
    health.delete(key);
    cleared = true;
  }
  return cleared;
}

/** Earliest remaining cooldown timestamp across a provider slot, or null when none is live. */
export function earliestGenericCooldownUntil(providerName: string, now = Date.now()): number | null {
  const prefix = `${oauthCredentialSlot(providerName)}\u0000`;
  let earliest: number | null = null;
  for (const [key, entry] of health) {
    if (!key.startsWith(prefix) || entry.cooldownUntil <= now) continue;
    if (earliest === null || entry.cooldownUntil < earliest) earliest = entry.cooldownUntil;
  }
  return earliest;
}

/** Clear all health entries globally or for one provider slot. */
export function clearGenericAccountHealthEntries(providerName?: string): void {
  if (!providerName || providerName === "meta-muse") museClearedAt.clear();
  if (!providerName) {
    health.clear();
    return;
  }
  const slot = oauthCredentialSlot(providerName);
  for (const key of [...health.keys()]) {
    if (key.startsWith(`${slot}\u0000`)) health.delete(key);
  }
}

/** Retire superseded `auth` cooldown entries for one account after re-login. */
export function clearSupersededGenericAuthHealth(providerName: string, accountId: string): void {
  const live = getAccountSet(providerName)?.accounts.find(row => row.id === accountId);
  const current = live ? credentialGeneration(live.credential) : undefined;
  const bare = genericHealthKey(providerName, accountId);
  for (const key of [...health.keys()]) {
    if (key !== bare && !key.startsWith(`${bare}\u0000`)) continue;
    const entry = health.get(key);
    if (!entry || entry.cooldownSource !== "auth") continue;
    if (current !== undefined && entry.identity === current) continue;
    health.delete(key);
  }
}
