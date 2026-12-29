import { assertHistoryWritePermit, type HistoryWritePermit } from "../history-lock";
import {
  restoreLegacyOpenaiHistory,
  syncCodexHistoryProvider,
  type CodexHistoryProvider,
  type CodexHistorySyncResult,
} from "../history-provider";

/** Everything a history mutation needs, with no ambient state. */
export interface HistoryWriteTarget {
  /** Canonical, absolute; the same identity H was acquired for. */
  readonly canonicalStateDbPath: string;
  /** Canonical, absolute path of the backup manifest for that database. */
  readonly canonicalBackupPath: string;
}

/** Apply opencodex routing to resumable history, or restore it to native. */
export function writeHistoryProviderTransition(
  permit: HistoryWritePermit,
  target: HistoryWriteTarget,
  provider: CodexHistoryProvider,
  withWriteGuard?: <T>(write: () => T) => T,
): CodexHistorySyncResult {
  assertHistoryWritePermit(permit, target.canonicalStateDbPath);
  return syncCodexHistoryProvider(provider, target.canonicalStateDbPath, target.canonicalBackupPath, { withWriteGuard });
}

/** Manifest-independent legacy ejection. */
export function writeLegacyOpenaiHistoryRecovery(
  permit: HistoryWritePermit,
  target: HistoryWriteTarget,
): CodexHistorySyncResult {
  assertHistoryWritePermit(permit, target.canonicalStateDbPath);
  return restoreLegacyOpenaiHistory(target.canonicalStateDbPath);
}
