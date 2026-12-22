/**
 * The one place that opens the usage ledger for reading.
 *
 * Every reader addresses rows by their byte offset in the ledger and never touches a file
 * descriptor, so how the ledger is stored stays a decision of this module. Appending
 * (`log.ts`) and replacing the file (`ledger-retention.ts`) are not reads and stay with their owners.
 */
import { closeSync, existsSync, fstatSync, openSync, readSync, type BigIntStats } from "node:fs";
import { usageLogPath } from "./log-normalize";

const READ_ALL_CHUNK_BYTES = 1024 * 1024;

export type UsageLogRevision = {
  path: string;
  /**
   * Exact decimal device and file id. NTFS file ids carry a sequence number in their
   * high bits and routinely exceed 2^53, so a Number would let two files compare equal.
   */
  dev: string;
  ino: string;
  birthtimeMs: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
};

/** An open ledger. It keeps reading the file it opened, even after the path names another one. */
export interface UsageLedgerFile {
  readonly path: string;
  /** Identity, size and times of the opened file as they are now. */
  revision(): UsageLogRevision;
  /** The same facts at full precision. */
  stat(): BigIntStats;
  /**
   * Reads ledger bytes from `position` into `target`. May return fewer bytes than asked for;
   * 0 means the ledger ends at `position`.
   */
  read(target: Buffer, targetOffset: number, length: number, position: number): number;
  close(): void;
}

/** Open the ledger. A missing file throws ENOENT, like the open it replaces. */
export function openUsageLedger(path: string = usageLogPath()): UsageLedgerFile {
  const fd = openSync(path, "r");
  let open = true;
  return {
    path,
    revision() {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new Error("usage log is not a regular file");
      const exact = fstatSync(fd, { bigint: true });
      return {
        path,
        dev: exact.dev.toString(),
        ino: exact.ino.toString(),
        birthtimeMs: Number(stat.birthtimeMs),
        size: Number(stat.size),
        mtimeMs: Number(stat.mtimeMs),
        ctimeMs: Number(stat.ctimeMs),
      };
    },
    stat: () => fstatSync(fd, { bigint: true }),
    read: (target, targetOffset, length, position) => readSync(fd, target, targetOffset, length, position),
    close() {
      if (!open) return;
      open = false;
      closeSync(fd);
    },
  };
}

export function currentUsageLogRevision(): UsageLogRevision | null {
  const path = usageLogPath();
  if (!existsSync(path)) return null;
  const ledger = openUsageLedger(path);
  try {
    return ledger.revision();
  } finally {
    ledger.close();
  }
}

/** Exactly `length` bytes at `position`, or null when the ledger ends before that. */
export function readUsageLedgerExactly(ledger: UsageLedgerFile, length: number, position: number): Buffer | null {
  const output = Buffer.allocUnsafe(length);
  for (let filled = 0; filled < length;) {
    const read = ledger.read(output, filled, length - filled, position + filled);
    if (read === 0) return null;
    filled += read;
  }
  return output;
}

/** The whole ledger, up to where it ends when the last read reaches it. */
export function readUsageLedgerToEnd(ledger: UsageLedgerFile): Buffer {
  const chunks: Buffer[] = [];
  for (let position = 0; ;) {
    const chunk = Buffer.allocUnsafe(READ_ALL_CHUNK_BYTES);
    const read = ledger.read(chunk, 0, chunk.length, position);
    if (read === 0) return Buffer.concat(chunks);
    chunks.push(chunk.subarray(0, read));
    position += read;
  }
}
