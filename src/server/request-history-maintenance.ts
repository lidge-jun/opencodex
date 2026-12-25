/**
 * Runs the request-history index upkeep on the Home's existing maintenance timer.
 *
 * Once a day it lets `maintainRequestHistoryIndex` remove an index in an old format or one nobody
 * has read for a month. While the file is in use it asks again on the next tick. The module stays
 * free of SQLite: the indexer loads only when there is a file to look at.
 */
import { readdirSync } from "node:fs";
import { getConfigDir } from "../config/paths";

export const REQUEST_HISTORY_MAINTENANCE_INTERVAL_MS = 86_400_000;
const HISTORY_FILE_PREFIX = "routing-history.sqlite";

/** The returned tick does nothing once `stopped` says that the proxy is shutting down. */
export function createRequestHistoryMaintenance(now: () => number = Date.now): (stopped?: () => boolean) => Promise<void> {
  let nextAt = Number.NEGATIVE_INFINITY;
  return async (stopped = () => false) => {
    if (now() < nextAt) return;
    if (!readdirSync(getConfigDir()).some(name => name.startsWith(HISTORY_FILE_PREFIX))) return;
    const { maintainRequestHistoryIndex } = await import("../routing/history/indexer");
    if (stopped()) return;
    if (maintainRequestHistoryIndex(now()) !== "busy") nextAt = now() + REQUEST_HISTORY_MAINTENANCE_INTERVAL_MS;
  };
}
