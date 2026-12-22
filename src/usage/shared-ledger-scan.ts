/**
 * One streaming ledger pass shared by every concurrent fold of the same ledger range (L1).
 *
 * When the filter projection cannot answer, or answers only a prefix, each filtered aggregate folds
 * the rest of the ledger itself with `scanUsageLedgerCooperatively`. A Remote Link Home relays one
 * keyed read per Child, so a stale, empty or far-behind projection turned N Children into N
 * concurrent passes over the same multi-gigabyte range. Here a fold joins the queued pass for the
 * same range (start offset, ledger identity and boundary digest); the pass fans every row out to
 * each joined callback, and every joiner receives the same scan result. A caller that arrives after
 * a pass started joins the next pass for that range, which starts when the running one ends, so a
 * burst costs at most one pass in flight and one queued per range, however many keys it carries.
 * Different ranges do not wait for each other.
 */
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
