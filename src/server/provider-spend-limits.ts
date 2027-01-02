import { join } from "node:path";
import { getConfigDir } from "../config/paths";
import type { OcxConfig } from "../types";
import type { PersistedUsageEntry } from "../usage/log";
import { budgetPeriodBounds, budgetProviderKey, utcDayKey, type BudgetExclusion } from "./api-key-budgets/policy";
import { pricedUsageIncrements } from "./api-key-budgets/increments";
import { spentNothing } from "../usage/entry-cost";
import { ApiKeyBudgetStore } from "./api-key-budgets/store";

type Limits = OcxConfig["providerSpendLimits"];
const spendListeners = new Set<() => void>();
let pending = false;

export function watchProviderSpend(listener: () => void): () => void {
  spendListeners.add(listener);
  return () => { spendListeners.delete(listener); };
}

// Notify outside the ledger write. Closing a socket may itself finalize a usage row.
function notifySettlement(): void {
  if (pending || !spendListeners.size) return;
  pending = true;
  queueMicrotask(() => {
    pending = false;
    for (const listener of spendListeners) {
      try { listener(); } catch { console.warn("[provider-spend] Live budget check failed"); }
    }
  });
}
// Copied with an attempt when a combo finalizes, but never serialized into usage or client logs.
export const spendRoute = Symbol("spendRoute");
let active: { home: string; store: ApiKeyBudgetStore; failed: boolean } | undefined;

export function closeProviderSpend(): void {
  const previous = active;
  active = undefined;
  previous?.store.close();
}

// Separate from key history: local callers have no key and a configured key can have any id.
function ledger() {
  const home = getConfigDir();
  if (active?.home === home) return active;
  closeProviderSpend();
  const store = ApiKeyBudgetStore.open(home, join(home, "provider-spend.sqlite"), { create: true, storeId: "provider-spend" });
  if (!store) throw new Error("Provider spend store unavailable");
  active = { home, store, failed: false };
  return active;
}

export function providerSpendExclusions(limits: Limits, now = Date.now()): BudgetExclusion[] | undefined {
  if (limits === null) return [{ budgetId: "provider-invalid", resetsAt: null, unavailable: true }];
  if (!limits?.length) {
    if (active) closeProviderSpend();
    return undefined;
  }
  const excluded: BudgetExclusion[] = [];
  for (const { provider, period, limitUsd } of limits) {
    const key = budgetProviderKey(provider);
    const { start, resetsAt } = budgetPeriodBounds(period, now);
    const rule = { provider: key, budgetId: "provider-" + period, resetsAt };
    try {
      const { store, failed } = ledger();
      if (failed || store.getMeta("incomplete")) {
        excluded.push({ ...rule, unavailable: true });
        continue;
      }
      const rows = store.buckets(key.toLowerCase(), start === null ? null : utcDayKey(start));
      if (rows.some(row => row.unpricedRequests > 0)) excluded.push({ ...rule, unavailable: true });
      else if (rows.reduce((sum, row) => sum + row.costMicroUsd, 0) / 1e6 >= limitUsd) excluded.push(rule);
    } catch {
      excluded.push({ ...rule, unavailable: true });
    }
  }
  return excluded;
}

// One finalized row, attributed per attempt. Never let a ledger failure skip the usage log.
export function recordProviderSpend(entry: PersistedUsageEntry, routedProvider?: string): void {
  if (!active) return;
  // The WebSocket upgrade is logged before any session usage exists.
  if (entry.status === 101 && !entry.usage && !entry.attempts?.length &&
    !entry.droppedAttempts?.length && !entry.spend?.sends) return;
  try {
    if (active.home !== getConfigDir()) return;
    const row = routedProvider ? { ...entry, routedProvider } : entry;
    const increments = pricedUsageIncrements(row, "").map((part, index) => {
      const attempt = row.attempts?.[index];
      const route = attempt && (attempt as { [spendRoute]?: string })[spendRoute];
      const provider = route ? budgetProviderKey(route) : part.provider;
      const missing = attempt ? !attempt.usage && !spentNothing(attempt)
        : !row.usage && (row.status < 400 || (row.spend?.sends ?? 0) > 0);
      return { ...part, provider, keyId: provider.toLowerCase(), model: "",
        unpricedRequests: missing ? 1 : part.unpricedRequests };
    });
    for (const group of row.droppedAttempts ?? []) {
      if (!group.costUnknown && !group.sends) continue;
      const keyId = budgetProviderKey(group.provider).toLowerCase();
      increments.push({ ...increments[0], keyId, provider: keyId, requests: 0, tokens: 0, costMicroUsd: 0, unpricedRequests: 1 });
    }
    active.store.add(increments);
  } catch {
    active.failed = true;
    try {
      active.store.setMeta({ incomplete: "1" });
    } catch {
      console.warn("[provider-spend] Could not persist the accounting gap. Review usage before restarting.");
    }
  }
  notifySettlement();
}
