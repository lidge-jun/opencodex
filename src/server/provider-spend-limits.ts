import { join } from "node:path";
import { getConfigDir } from "../config/paths";
import type { OcxConfig } from "../types";
import type { PersistedUsageEntry } from "../usage/log";
import { budgetPeriodBounds, budgetProviderKey, utcDayKey, type BudgetExclusion } from "./api-key-budgets/policy";
import { pricedUsageIncrements } from "./api-key-budgets/increments";
import { spentNothing } from "../usage/entry-cost";
import { ApiKeyBudgetStore } from "./api-key-budgets/store";
import type { AdmissionLease } from "../lib/admission";

type Limits = OcxConfig["providerSpendLimits"];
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

// Startup migrations persist aliases before saving config. A retry or failed save leaves
// the original buckets readable and never copies a charge twice.
export function carryProviderSpend(before: Limits, after: Limits): void {
  before?.forEach((rule, index) => {
    const next = after?.[index];
    if (!next || next.provider === rule.provider) return;
    const from = budgetProviderKey(rule.provider).toLowerCase();
    const to = budgetProviderKey(next.provider).toLowerCase();
    ledger().store.addAliases([{ keyId: to, budgetId: "provider", from: { provider: from }, to: { provider: to } }]);
  });
}

function providerBuckets(store: ApiKeyBudgetStore, key: string, since: string | null) {
  const keys = new Set([key]);
  for (const id of keys) {
    for (const alias of store.aliases(id)) if (alias.from.provider) keys.add(alias.from.provider);
  }
  return [...keys].flatMap(id => store.buckets(id, since));
}

export function providerSpendExclusions(limits: Limits, now = Date.now(), additionalMicros = 0): BudgetExclusion[] | undefined {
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
      const rows = providerBuckets(store, key.toLowerCase(), start === null ? null : utcDayKey(start));
      if (rows.some(row => row.unpricedRequests > 0)) excluded.push({ ...rule, unavailable: true });
      else {
        const used = rows.reduce((sum, row) => sum + row.costMicroUsd, 0);
        if (used / 1e6 >= limitUsd || (used + additionalMicros) / 1e6 > limitUsd) excluded.push(rule);
      }
    } catch {
      excluded.push({ ...rule, unavailable: true });
    }
  }
  return excluded;
}

// The active turn owns the hold through streaming, cancellation and exceptional exits.
// Check and claim synchronously. A re-entry by the same turn is not a second request.
const held = new Map<string, number>();
const owners = new WeakMap<AdmissionLease, Set<string>>();

export function reserveProviderTurn(limits: Limits, provider: string, turn: AdmissionLease | undefined) {
  if (!limits?.some(rule => rule.reserveUsd !== undefined)) return;
  const key = budgetProviderKey(provider).toLowerCase();
  const matching = limits.filter(rule => budgetProviderKey(rule.provider).toLowerCase() === key);
  const reserve = Math.max(0, ...matching.map(rule => rule.reserveUsd ?? 0));
  const rounded = Math.round(reserve * 1e6);
  const amount = rounded / 1e6 < reserve ? rounded + 1 : rounded;
  if (!amount) return;
  const slot = JSON.stringify([getConfigDir(), key]);
  if (turn && owners.get(turn)?.has(slot)) return;
  const unavailable = { provider: key, budgetId: "provider-reservation", resetsAt: null, unavailable: true as const };
  if (!turn || !("attach" in turn) || typeof turn.attach !== "function") return unavailable;
  const total = (held.get(slot) ?? 0) + amount;
  const refusal = providerSpendExclusions(matching, Date.now(), total)?.[0];
  if (refusal) return { ...refusal, resetsAt: null };
  const claims = owners.get(turn) ?? new Set<string>();
  owners.set(turn, claims);
  claims.add(slot);
  held.set(slot, total);
  const release = () => {
    if (!claims.delete(slot)) return;
    const remaining = (held.get(slot) ?? 0) - amount;
    if (remaining > 0) held.set(slot, remaining);
    else held.delete(slot);
  };
  try { turn.attach({ release }); }
  catch { release(); return unavailable; }
  if (!claims.has(slot)) return unavailable;
}

// One finalized row, attributed per attempt. Never let a ledger failure skip the usage log.
export function recordProviderSpend(entry: PersistedUsageEntry, routedProvider?: string): void {
  if (!active) return;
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
}
