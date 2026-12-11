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
