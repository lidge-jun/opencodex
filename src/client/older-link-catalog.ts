import type { RawEntry } from "../codex/catalog/parsing";
import { clearProviderPersistentLevel, hasProviderPersistentLevel } from "../codex/catalog/persistent-reasoning";

/** Marks one response only, so no earlier connection can vouch for a catalog after a Home rollback. */
const olderCatalogs = new WeakSet<Response>();

export function markOlderLinkCatalog(response: Response): void {
  olderCatalogs.add(response);
}

/** A rolled-back Home may still serve its successor's catalog. Only the copy installed here loses the offers. */
export function catalogBodyForOlderHome(response: Response, catalog: { models: RawEntry[] }): string | undefined {
  if (!olderCatalogs.has(response) || !catalog.models.some(hasProviderPersistentLevel)) return undefined;
  for (const row of catalog.models) clearProviderPersistentLevel(row);
  return JSON.stringify(catalog);
}
