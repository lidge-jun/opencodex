import { normalizeJevQuotaTiers, type JevQuotaTiers } from "../../src/combos/jev-quota-config";
import type { OcxComboCapabilityPolicy, OcxComboContextWindowPolicy } from "../../src/types/combo-capability-policy";
import type { OcxComboJevEffortMode } from "../../src/types/combo-jev-effort-mode";

export interface ComboPolicies {
  capabilityPolicy?: OcxComboCapabilityPolicy;
  contextWindowPolicy?: OcxComboContextWindowPolicy;
  cooldownReprobe?: { enabled: boolean; intervalMs?: number };
  decisionQuotaSignals?: boolean | null;
  decisionQuotaTiers?: JevQuotaTiers | null;
  jevSubscriptionFallback?: boolean | null;
  jevEffortMode?: OcxComboJevEffortMode;
}

export const REPROBE_MIN_MS = 1000;
export const REPROBE_MAX_MS = 86_400_000;
export const REPROBE_DEFAULT_MS = 300_000;

export function invalidReprobe(value: ComboPolicies["cooldownReprobe"]) {
  const ms = value?.intervalMs;
  return value?.enabled === true && ms !== undefined && (!Number.isSafeInteger(ms) || ms < REPROBE_MIN_MS || ms > REPROBE_MAX_MS);
}

export function parseComboPolicies(row: Record<string, unknown>): ComboPolicies {
  const result: ComboPolicies = {};
  if (row.capabilityPolicy === "union") result.capabilityPolicy = "union";
  if (row.contextWindowPolicy === "max") result.contextWindowPolicy = "max";
  const probe = row.cooldownReprobe;
  if (probe && typeof probe === "object" && "enabled" in probe && probe.enabled === true) {
    const intervalMs = "intervalMs" in probe ? probe.intervalMs : REPROBE_DEFAULT_MS;
    if (typeof intervalMs === "number" && !invalidReprobe({ enabled: true, intervalMs })) {
      result.cooldownReprobe = { enabled: true, intervalMs };
    }
  }
  if (row.strategy === "jev") {
    if (row.jevEffortMode === "client") result.jevEffortMode = "client";
    if (row.decisionQuotaSignals === true) result.decisionQuotaSignals = true;
    if (row.jevSubscriptionFallback === true) result.jevSubscriptionFallback = true;
    const tiers = normalizeJevQuotaTiers(row.decisionQuotaTiers);
    if (tiers) result.decisionQuotaTiers = tiers;
  }
  return result;
}

type PolicyDraft = ComboPolicies & { strategy: string };

// Match the sparse GET shape when comparing defaults. Invalid numeric drafts must
// remain dirty and correctable, even when the previous value was absent.
export function tierValues(tiers: ComboPolicies["decisionQuotaTiers"]) {
  if (!tiers) return null;
  return [tiers.moderate, tiers.limited, tiers.nearlyExhausted].map(value =>
    value !== undefined && !Number.isFinite(value) ? String(value) : value);
}

export function comboPolicyValues(item: PolicyDraft) {
  return {
    capabilityPolicy: item.capabilityPolicy ?? "intersection",
    contextWindowPolicy: item.contextWindowPolicy ?? "min",
    cooldownReprobe: item.cooldownReprobe?.enabled ? item.cooldownReprobe.intervalMs ?? REPROBE_DEFAULT_MS : null,
    ...(item.strategy === "jev" ? {
      jevEffortMode: item.jevEffortMode ?? "decide",
      decisionQuotaSignals: !!item.decisionQuotaSignals,
      jevSubscriptionFallback: !!item.jevSubscriptionFallback,
      decisionQuotaTiers: tierValues(item.decisionQuotaTiers),
    } : {}),
  };
}

// PUT keeps omitted fields, including on rename. Send only changed settings and
// spell out each reset. The server removes JEV fields on a strategy change.
export function comboPolicyPatch(item: PolicyDraft, stored?: PolicyDraft | null): ComboPolicies {
  const before = comboPolicyValues(stored ?? { strategy: item.strategy });
  const next = comboPolicyValues(item);
  const patch: ComboPolicies = {};
  if (next.capabilityPolicy !== before.capabilityPolicy) patch.capabilityPolicy = next.capabilityPolicy;
  if (next.contextWindowPolicy !== before.contextWindowPolicy) patch.contextWindowPolicy = next.contextWindowPolicy;
  if (next.cooldownReprobe !== before.cooldownReprobe) {
    patch.cooldownReprobe = item.cooldownReprobe?.enabled ? item.cooldownReprobe : { enabled: false };
  }
  if (item.strategy === "jev") {
    if (next.jevEffortMode !== (before.jevEffortMode ?? "decide")) patch.jevEffortMode = next.jevEffortMode;
    for (const key of ["decisionQuotaSignals", "jevSubscriptionFallback"] as const) {
      if (next[key] !== !!before[key]) patch[key] = item[key] ?? null;
    }
    if (JSON.stringify(next.decisionQuotaTiers) !== JSON.stringify(before.decisionQuotaTiers ?? null)) {
      patch.decisionQuotaTiers = item.decisionQuotaTiers ?? null;
    }
  }
  return patch;
}
