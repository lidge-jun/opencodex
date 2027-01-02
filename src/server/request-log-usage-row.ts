import { appendUsageEntry, type PersistedUsageEntry } from "../usage/log";
import { recordApiKeyUsage } from "./api-key-budgets/runtime";
import { recordProviderSpend } from "./provider-spend-limits";

/**
 * Persists one finalized request row. Per-key budget consumption is recorded before the ledger
 * append, and independently of it: an exhausted budget must stay exhausted even when usage.jsonl
 * could not take the row. `recordApiKeyUsage` never throws, so the append always runs.
 */
export function persistUsageRow(entry: PersistedUsageEntry, routedProvider?: string): void {
  recordApiKeyUsage(entry);
  recordProviderSpend(entry, routedProvider);
  appendUsageEntry(entry);
}

export type RoutedProviderLogField = Pick<PersistedUsageEntry, "routedProvider">;

export function routedProviderField(row: { provider: string; admissionKind?: string; routedProvider?: string }): RoutedProviderLogField {
  return row.admissionKind === "configured" ? { routedProvider: row.routedProvider ?? row.provider } : {};
}

export function logAccountNamespaceRoute(logCtx: { provider: string } & RoutedProviderLogField, providerName: string, namespace: string): void {
  logCtx.provider = `${providerName}-${namespace}`;
  logCtx.routedProvider = providerName;
}
