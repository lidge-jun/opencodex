/** Kiro login identity and persisted evidence entrypoints. */
import { hydrateAccountQuotaCache, persistAccountQuotaCache } from "./quota/account-cache";

export { kiroEvidenceIdentity, type KiroPersistedQuota, type KiroPersistedVerdict } from "./kiro-usage-state";

export function hydrateKiroAccountState(): void { hydrateAccountQuotaCache(); }
export function persistKiroAccountState(): void { persistAccountQuotaCache(); }
