import { isPassiveRead } from "../../lib/passive-read";
import { readUsageSourceGroups } from "../../usage/filter-index";
import { scanUsageLedgerCooperatively } from "../../usage/ledger-scanner";
import { currentUsageLogRevision, usageLogIdentityKey, usageLogRevisionKey } from "../../usage/log";
import { createSourceFacetAccumulator } from "../../usage/source-facets";
import { snapshotConfiguredKeyIds, type UsageSourceFields, type UsageSourceFilter } from "../../usage/source-filter";
import { rangeWindow } from "../../usage/summary";

const MAX_FLIGHTS = 4;
const flights = new Map<string, Promise<SourceFacets>>();

export class SourceFacetsBusyError extends Error {}
type SourceFacets = ReturnType<ReturnType<typeof createSourceFacetAccumulator>["snapshot"]> & {
  sourceFilter: UsageSourceFilter;
  window: { since: number; until: number; timeZone: string };
  usageIncomplete: boolean;
};

/**
 * Fold the window into `accumulator` and report whether the ledger had unreadable rows.
 *
 * The filter index already projects every field a source filter reads, so it answers all app and
 * device counts with grouped counts instead of a full ledger scan (a 2 GB ledger took about a
 * minute to scan, past the dashboard's deadline). A passive read must not write the projection,
 * and an unusable projection returns null; both keep the streaming scan.
 */
async function foldFacetRows(
  accumulator: ReturnType<typeof createSourceFacetAccumulator>,
  window: { since: number; until: number },
): Promise<boolean> {
  const grouped = isPassiveRead() ? null : await readUsageSourceGroups(window);
  if (grouped) {
    for (const group of grouped.groups) {
      // The projection stores an absent field as NULL; the filter treats only `undefined` as absent.
      accumulator.addGroup({
        client: (group.client ?? undefined) as UsageSourceFields["client"],
        surface: (group.surface ?? undefined) as UsageSourceFields["surface"],
        apiKeyId: group.apiKeyId ?? undefined,
        admissionKind: (group.admissionKind ?? undefined) as UsageSourceFields["admissionKind"],
      }, group.requests);
    }
    return grouped.snapshot.oversizedRows > 0 || grouped.snapshot.invalidRows > 0;
  }
  const scan = await scanUsageLedgerCooperatively({ onEntry: row => accumulator.add(row) });
  return scan.oversizedRows > 0 || scan.invalidRows > 0;
}

/** Single-flight identical requests; never retain arbitrary historical key IDs. */
export async function getUsageSourceFacets(filter: UsageSourceFilter, configuredIds: readonly string[]): Promise<SourceFacets> {
  const ids = snapshotConfiguredKeyIds(configuredIds);
  const captured: UsageSourceFilter = { client: filter.client, device: { ...filter.device } };
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const revision = currentUsageLogRevision();
  const key = JSON.stringify([captured, ids, timeZone, usageLogIdentityKey(revision), usageLogRevisionKey(revision)]);
  const existing = flights.get(key);
  if (existing) return existing;
  if (flights.size >= MAX_FLIGHTS) throw new SourceFacetsBusyError("usage facets busy");
  const flight = (async () => {
    const until = Date.now();
    const since = rangeWindow("30d", until).since!;
    const accumulator = createSourceFacetAccumulator(captured, ids, { since, until });
    const incomplete = await foldFacetRows(accumulator, { since, until });
    if (Intl.DateTimeFormat().resolvedOptions().timeZone !== timeZone) throw new Error("time zone changed");
    return { ...accumulator.snapshot(), sourceFilter: captured, window: { since, until, timeZone },
      usageIncomplete: incomplete };
  })();
  flights.set(key, flight);
  try { return await flight; } finally { if (flights.get(key) === flight) flights.delete(key); }
}
