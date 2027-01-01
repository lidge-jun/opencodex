import { resolveDesktopNoticeSink } from "../codex/low-quota-desktop-notifier";
import type { OcxConfig } from "../types";
import { budgetPeriodBounds, budgetProviderKey, utcDayKey } from "./api-key-budgets/policy";
import type { ApiKeyBudgetStore, KeyUsageIncrement } from "./api-key-budgets/store";

type Limits = NonNullable<OcxConfig["providerSpendLimits"]>;

function notify(body: string): void {
  console.warn("[provider-spend] " + body);
  const send = resolveDesktopNoticeSink();
  if (send) void send({ title: "OpenCodex budget", body }, new AbortController().signal)
    .catch(() => console.warn("[provider-spend] Desktop notification failed"));
}

// Evaluate after settlement so the last request in a window can trigger a notice on its own.
// The rule number identifies the budget without exposing provider names on the lock screen.
export function warnProviderSpend(
  store: Pick<ApiKeyBudgetStore, "getMeta" | "setMeta" | "buckets">,
  limits: Limits,
  increments: readonly Pick<KeyUsageIncrement, "keyId" | "costMicroUsd">[],
  chargedAt: number,
  emit = notify,
): void {
  try {
    if (store.getMeta("incomplete")) return;
    const paid = new Set(increments.filter(row => row.costMicroUsd > 0).map(row => row.keyId));
    const groups = new Map<string, { key: string; rule: Limits[number]; thresholds: Map<number, number> }>();
    for (const [index, rule] of limits.entries()) {
      if (!rule.warnAtPercent?.length) continue;
      const key = budgetProviderKey(rule.provider).toLowerCase();
      if (!paid.has(key)) continue;
      const id = JSON.stringify([key, rule.period, rule.limitUsd]);
      const group = groups.get(id) ?? { key, rule, thresholds: new Map<number, number>() };
      for (const percent of rule.warnAtPercent) {
        if (!group.thresholds.has(percent)) group.thresholds.set(percent, index + 1);
      }
      groups.set(id, group);
    }
    for (const [id, { key, rule, thresholds }] of groups) {
      const { start, resetsAt } = budgetPeriodBounds(rule.period, chargedAt);
      const rows = store.buckets(key, start === null ? null : utcDayKey(start), resetsAt === null ? null : utcDayKey(resetsAt));
      if (rows.some(row => row.unpricedRequests > 0)) continue;
      const micros = rows.reduce((sum, row) => sum + row.costMicroUsd, 0);
      const highest = Math.max(0, ...[...thresholds.keys()].filter(percent => micros / (percent * 10_000) >= rule.limitUsd));
      if (!highest) continue;
      const marker = "warning:" + id + ":" + start;
      if (Number(store.getMeta(marker)) >= highest) continue;
      store.setMeta({ [marker]: String(highest) });
      emit(`Provider budget #${thresholds.get(highest)} (${rule.period}) reached ${highest}% of its estimated USD limit.`);
    }
  } catch {
    // Notification errors must never flag a successful usage write as incomplete.
    console.warn("[provider-spend] Could not process budget warnings");
  }
}
