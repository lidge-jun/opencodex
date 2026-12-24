/** Runs one compaction pass off the serving thread, at a quarter of one core at most. */
import { compactUsageLedger, type CompactionOutcome } from "./ledger-compaction";

declare const self: Worker;

export interface CompactionRequest { ledgerPath: string; rotate: boolean; maxBytes?: number; rotateBytes?: number; graceMs?: number }
export type CompactionReply = { type: "done"; outcome: CompactionOutcome } | { type: "failed"; reason: string };

const BYTES_PER_PAUSE = 4 * 1024 * 1024;
/** Rest three times as long as the work took. */
const REST_RATIO = 3;

function pacer(): (bytes: number) => Promise<void> {
  let bytes = 0;
  let workedFrom = performance.now();
  return async count => {
    bytes += count;
    if (bytes < BYTES_PER_PAUSE) return;
    bytes = 0;
    await Bun.sleep((performance.now() - workedFrom) * REST_RATIO);
    workedFrom = performance.now();
  };
}

self.onmessage = async (event: MessageEvent<CompactionRequest>) => {
  let reply: CompactionReply;
  try {
    reply = { type: "done", outcome: await compactUsageLedger({ ...event.data, pause: pacer() }) };
  } catch (error) {
    reply = { type: "failed", reason: error instanceof Error ? error.message : String(error) };
  }
  self.postMessage(reply);
};
