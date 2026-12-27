import { appendUsageEntry, type PersistedUsageEntry } from "../usage/log";
import { recordApiKeyUsage } from "./api-key-budgets/runtime";

/**
 * Persists one finalized request row. Per-key budget consumption is recorded before the ledger
 * append, and independently of it: an exhausted budget must stay exhausted even when usage.jsonl
 * could not take the row. `recordApiKeyUsage` never throws, so the append always runs.
 */
export function persistUsageRow(entry: PersistedUsageEntry): void {
  recordApiKeyUsage(entry);
  appendUsageEntry(entry);
}

/** The provider a request was routed to, beside the provider label it logs (`PersistedUsageEntry.routedProvider`). */
export type RoutedProviderLogField = Pick<PersistedUsageEntry, "routedProvider">;

/**
 * The `routedProvider` a configured key's row records: the provider an account namespace routed it
 * to, else its own. Rows of other admissions record none.
 */
export function routedProviderField(row: { provider: string; admissionKind?: string; routedProvider?: string }): RoutedProviderLogField {
  return row.admissionKind === "configured" ? { routedProvider: row.routedProvider ?? row.provider } : {};
}

/** Log a Codex account-namespace route under its `<provider>-<namespace>` label, with the provider it routes to beside it. */
export function logAccountNamespaceRoute(logCtx: { provider: string } & RoutedProviderLogField, providerName: string, namespace: string): void {
  logCtx.provider = `${providerName}-${namespace}`;
  logCtx.routedProvider = providerName;
}
