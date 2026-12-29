/** One streaming ledger pass shared by every concurrent fold of the same ledger range (L1). */
import type { PersistedUsageEntry } from "./log";
import { scanUsageLedgerCooperatively, type UsageLedgerScanResult } from "./ledger-scanner";

/** The range a fold covers; omitted, the whole ledger from byte zero. */
export interface SharedLedgerRange {
  startAtBytes: number;
  expectedIdentityKey: string;
  expectedProcessedThroughDigest: string;
}

type Subscriber = {
  onEntry: (entry: PersistedUsageEntry) => void;
  failure: { error: unknown } | null;
  resolve: (result: UsageLedgerScanResult) => void;
  reject: (error: unknown) => void;
};

type Lane = { queued: Subscriber[] | null; tail: Promise<void> };

const lanes = new Map<string, Lane>();

function rangeKey(range: SharedLedgerRange | undefined): string {
  return range
    ? JSON.stringify([range.startAtBytes, range.expectedIdentityKey, range.expectedProcessedThroughDigest])
    : "full";
}

async function runPass(key: string, lane: Lane, batch: Subscriber[], range: SharedLedgerRange | undefined): Promise<void> {
  if (lane.queued === batch) lane.queued = null;
  try {
    const result = await scanUsageLedgerCooperatively({
      ...(range ?? {}),
      onEntry: entry => {
        for (const subscriber of batch) {
          if (subscriber.failure) continue;
          // One joiner's failure must not abort the pass for the others.
          try { subscriber.onEntry(entry); } catch (error) { subscriber.failure = { error }; }
        }
      },
    });
    for (const subscriber of batch) {
      if (subscriber.failure) subscriber.reject(subscriber.failure.error);
      else subscriber.resolve(result);
    }
  } catch (error) {
    for (const subscriber of batch) subscriber.reject(error);
  } finally {
    if (!lane.queued && lanes.get(key) === lane) lanes.delete(key);
  }
}

/** Fold the ledger (or `range` of it) into `onEntry`, sharing the pass with concurrent callers. */
export function scanUsageLedgerShared(
  onEntry: (entry: PersistedUsageEntry) => void,
  range?: SharedLedgerRange,
): Promise<UsageLedgerScanResult> {
  return new Promise((resolve, reject) => {
    const subscriber: Subscriber = { onEntry, failure: null, resolve, reject };
    const key = rangeKey(range);
    let lane = lanes.get(key);
    if (lane?.queued) {
      lane.queued.push(subscriber);
      return;
    }
    if (!lane) {
      lane = { queued: null, tail: Promise.resolve() };
      lanes.set(key, lane);
    }
    const batch = [subscriber];
    const current = lane;
    current.queued = batch;
    // One macrotask lets callers that arrive in the same turn join before the pass opens the ledger.
    current.tail = current.tail
      .then(() => new Promise<void>(next => setTimeout(next, 0)))
      .then(() => runPass(key, current, batch, range));
  });
}
