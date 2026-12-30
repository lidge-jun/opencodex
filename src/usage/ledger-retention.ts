/** Opt-in size limit for the canonical usage ledger. */
import { atomicWriteFileStreamed } from "../config/atomic-write";
import { currentUsageLogRevision, openUsageLedger, type UsageLedgerFile, type UsageLogRevision } from "./ledger-file";
import { readLedgerLayout, readRestoreMark } from "./ledger-layout";
import { writeFully } from "./ledger-part";
import {
  usageLogIdentityKey,
  usageLogPath,
  usageLogRevisionKey,
} from "./log";
import {
  MIN_USAGE_LEDGER_MAX_BYTES,
  USAGE_LEDGER_RETENTION_TARGET_RATIO,
} from "./retention-contract";

/** Bounded copy buffer. Matches the ledger scanner's chunk so one storage policy governs both. */
const COPY_CHUNK_BYTES = 1024 * 1024;

export class UsageLedgerRevisionChangedError extends Error {
  readonly code = "usage_ledger_revision_changed";

  constructor() {
    super("usage ledger changed while its retained span was being published");
    this.name = "UsageLedgerRevisionChangedError";
  }
}

export type UsageLedgerRetentionResult =
  | { kind: "disabled" }
  | { kind: "unchanged"; currentBytes: number }
  | { kind: "replaced"; currentBytes: number; removedBytes: number }
  | { kind: "deferred"; currentBytes: number; reason: "revision-changed" | "no-boundary" | "split" };

/** The first LF at or after `from`, so the retained span starts on a row boundary. */
function firstRowBoundary(ledger: UsageLedgerFile, from: number, end: number): number | null {
  const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  for (let position = from; position < end;) {
    const read = ledger.read(buffer, 0, Math.min(buffer.byteLength, end - position), position);
    if (read <= 0) return null;
    const index = buffer.subarray(0, read).indexOf(0x0a);
    if (index >= 0) return position + index + 1;
    position += read;
  }
  return null;
}

function copyRange(source: UsageLedgerFile, targetFd: number, from: number, to: number): void {
  const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
  for (let position = from; position < to;) {
    const read = source.read(buffer, 0, Math.min(buffer.byteLength, to - position), position);
    if (read <= 0) throw new Error("usage ledger shrank while its retained span was copied");
    writeFully(targetFd, buffer.subarray(0, read));
    position += read;
  }
}

function sameRevision(a: UsageLogRevision | null, b: UsageLogRevision | null): boolean {
  return a !== null && b !== null
    && usageLogIdentityKey(a) === usageLogIdentityKey(b)
    && usageLogRevisionKey(a) === usageLogRevisionKey(b)
    && a.size === b.size;
}

/** Trim the ledger to the newest whole rows when it exceeds `maxBytes`. */
export function enforceUsageLedgerSizeLimit(
  maxBytes: number | undefined,
  /** Runs after the retained span is copied and before the pre-rename check. */
  options: { onSpanCopied?: () => void } = {},
): UsageLedgerRetentionResult {
  if (maxBytes === undefined || !Number.isSafeInteger(maxBytes) || maxBytes < MIN_USAGE_LEDGER_MAX_BYTES) {
    return { kind: "disabled" };
  }
  const captured = currentUsageLogRevision();
  if (!captured || captured.size <= maxBytes) {
    return captured ? { kind: "unchanged", currentBytes: captured.size } : { kind: "disabled" };
  }
  const path = usageLogPath();
  // The rows are in several files. The compactor drops whole old ones instead (ledger-compaction.ts).
  // The same while a restore still has to clean up: it recognizes its file by the oldest rows.
  if (readLedgerLayout(path) !== null || readRestoreMark(path).state !== "none") return { kind: "deferred", currentBytes: captured.size, reason: "split" };
  // Trim below the ceiling rather than to it, so an append does not immediately re-cross the
  // line and make every subsequent append pay for a full rewrite.
  const target = Math.floor(maxBytes * USAGE_LEDGER_RETENTION_TARGET_RATIO);
  let source: UsageLedgerFile;
  try {
    source = openUsageLedger(path);
  } catch {
    return { kind: "deferred", currentBytes: captured.size, reason: "revision-changed" };
  }
  try {
    const opened = source.revision();
    if (opened.size !== captured.size || opened.ino !== captured.ino) {
      return { kind: "deferred", currentBytes: captured.size, reason: "revision-changed" };
    }
    const start = firstRowBoundary(source, Math.max(0, captured.size - target), captured.size);
    // No LF in the retained window means one row is larger than the whole target. Deleting it
    // would empty the ledger to satisfy a ceiling it cannot meet, so nothing is done.
    if (start === null || start >= captured.size) {
      return { kind: "deferred", currentBytes: captured.size, reason: "no-boundary" };
    }
    atomicWriteFileStreamed(path, descriptor => {
      copyRange(source, descriptor, start, captured.size);
      // Windows cannot replace a destination held open by this reader. The
      // copied bytes are complete; keep the pathname revision guard below.
      source.close();
      options.onSpanCopied?.();
    }, {
      // The last possible moment. Anything that appended, replaced or rewrote the ledger while
      // the copy ran moves size, inode or revision metadata, and the throw leaves both the
      // original file and that write exactly as they are.
      validateBeforeRename: () => {
        if (!sameRevision(currentUsageLogRevision(), captured)) {
          throw new UsageLedgerRevisionChangedError();
        }
      },
    });
    return { kind: "replaced", currentBytes: captured.size - start, removedBytes: start };
  } catch (error) {
    if (error instanceof UsageLedgerRevisionChangedError) {
      return { kind: "deferred", currentBytes: captured.size, reason: "revision-changed" };
    }
    throw error;
  } finally {
    source.close();
  }
}
