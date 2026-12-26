import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "../config";
import { readCompactionFailure, strandedRows, waitingRowBytes } from "./ledger-compaction";
import { openLedgerPiece, readLedgerLayout, usageSegmentsDir } from "./ledger-layout";
import { usageLogPath } from "./log";

export interface UsageLedgerStatus {
  compression: boolean;
  /** Bytes of history rows, as they would be in one plain file. */
  historyBytes: number;
  /** What the files take on the disk. */
  storedBytes: number;
  compressedParts: number;
  /** Renamed plain files that are still there. They go once their compressed copies are proven. */
  waitingFiles: number;
  /** Bytes of late rows that readers do not see until a run that was cut off has been finished. */
  waitingRowBytes: number;
  /** Set when those rows only come back by hand. */
  strandedRows?: string;
  problem?: { since: string; reason: string };
}

const MEASURE_ATTEMPTS = 5;

export function readUsageLedgerStatus(options?: {
  compression?: boolean;
  ledgerPath?: string;
}): UsageLedgerStatus {
  const path = options?.ledgerPath ?? usageLogPath();
  const compression = options?.compression ?? (loadConfig().usageLedgerCompression === true);
  const measure = (): UsageLedgerStatus | null => {
    const layout = readLedgerLayout(path, { allowOverflow: true });
    const plain = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
    const status: UsageLedgerStatus = {
      compression,
      historyBytes: plain,
      storedBytes: plain,
      compressedParts: 0,
      waitingFiles: 0,
      waitingRowBytes: waitingRowBytes(path),
    };
    for (const piece of layout?.pieces ?? []) {
      if (piece.kind === "pending") {
        status.historyBytes += statSync(piece.path).size;
        status.waitingFiles += 1;
        continue;
      }
      const part = openLedgerPiece(piece, layout!.original);
      try {
        status.historyBytes += part.end - part.start;
        status.compressedParts += 1;
      } finally {
        part.close();
      }
    }
    // Every file counts, also a compressed copy whose original is still there.
    if (layout) {
      const segmentsDir = usageSegmentsDir(path);
      for (const name of readdirSync(segmentsDir)) {
        status.storedBytes += statSync(join(segmentsDir, name)).size;
      }
    }
    return readLedgerLayout(path, { allowOverflow: true })?.names === layout?.names ? status : null;
  };
  // The proxy can rename or delete a file meanwhile. Then its rows would count twice or not at all.
  let status: UsageLedgerStatus | null = null;
  for (let attempt = 1; status === null; attempt += 1) {
    try {
      status = measure();
      if (status === null && attempt === MEASURE_ATTEMPTS) {
        throw new Error("the request history kept changing while it was measured; try again");
      }
    } catch (error) {
      if (attempt === MEASURE_ATTEMPTS || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const stranded = strandedRows(path);
  const problem = readCompactionFailure(path);
  return {
    ...status,
    ...(stranded ? { strandedRows: stranded } : {}),
    ...(problem ? { problem } : {}),
  };
}
