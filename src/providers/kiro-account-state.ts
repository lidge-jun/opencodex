import { hydrateAccountQuotaCache, persistAccountQuotaCache } from "./quota/account-cache";

export function hydrateKiroAccountState(): void {
  hydrateAccountQuotaCache();
}

export function persistKiroAccountState(): void {
  persistAccountQuotaCache();
}
