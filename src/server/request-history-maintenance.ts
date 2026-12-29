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
