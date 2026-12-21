/**
 * One streaming ledger pass shared by every concurrent filtered fallback (L1).
 *
 * When the filter projection cannot answer, each filtered aggregate falls back to a full
 * `scanUsageLedgerCooperatively` pass. A Remote Link Home relays one keyed read per Child, so a
 * stale projection turned N Children into N concurrent passes over a multi-gigabyte ledger. Here a
 * fallback joins the pass that has not started yet; the pass fans every row out to each joined
 * accumulator, and every joiner receives the same scan result. A caller that arrives after a pass
 * started joins the next one, which starts when the running pass ends, so a burst costs at most
 * one pass in flight and one queued, however many keys it carries.
 */
import type { PersistedUsageEntry } from "./log";
import { scanUsageLedgerCooperatively, type UsageLedgerScanResult } from "./ledger-scanner";

type Subscriber = {
  onEntry: (entry: PersistedUsageEntry) => void;
  failure: { error: unknown } | null;
  resolve: (result: UsageLedgerScanResult) => void;
  reject: (error: unknown) => void;
};

let queued: Subscriber[] | null = null;
let tail: Promise<void> = Promise.resolve();

async function runPass(batch: Subscriber[]): Promise<void> {
  if (queued === batch) queued = null;
  try {
    const result = await scanUsageLedgerCooperatively({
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
  }
}

/** Fold the whole ledger into `onEntry`, sharing the pass with concurrent callers. */
export function scanUsageLedgerShared(
  onEntry: (entry: PersistedUsageEntry) => void,
): Promise<UsageLedgerScanResult> {
  return new Promise((resolve, reject) => {
    const subscriber: Subscriber = { onEntry, failure: null, resolve, reject };
    if (queued) {
      queued.push(subscriber);
      return;
    }
    const batch = [subscriber];
    queued = batch;
    // One macrotask lets callers that arrive in the same turn join before the pass opens the ledger.
    tail = tail
      .then(() => new Promise<void>(next => setTimeout(next, 0)))
      .then(() => runPass(batch));
  });
}
