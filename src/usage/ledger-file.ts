/**
 * The one place that opens the usage ledger for reading.
 *
 * Every reader addresses rows by their byte offset in the ledger and never touches a file
 * descriptor, so how the ledger is stored stays a decision of this module. Appending
 * (`log.ts`) and replacing the file (`ledger-retention.ts`) are not reads and stay with their owners.
 */
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { fillLedgerGap, ledgerIdentityText, readLedgerLayout, UsageLedgerIncompleteError, type LedgerLayout, type LedgerPiece } from "./ledger-layout";
import { openLedgerPart, type LedgerPart } from "./ledger-part";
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

/** What identifies one state of the ledger, at full precision. */
export interface UsageLedgerStat {
  dev: string;
  ino: string;
  size: number;
  birthtimeNs: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

/** An open ledger. It keeps reading the files it opened, even after the path names another one. */
export interface UsageLedgerFile {
  readonly path: string;
  /** Identity, size and times of the opened file as they are now. */
  revision(): UsageLogRevision;
  /** The same facts at full precision. */
  stat(): UsageLedgerStat;
  /**
   * Reads ledger bytes from `position` into `target`. May return fewer bytes than asked for;
   * 0 means the ledger ends at `position`.
   */
  read(target: Buffer, targetOffset: number, length: number, position: number): number;
  /** Row bytes between two offsets, without the filler that follows a renamed file. */
  storedBytes(from: number, to: number): number;
  close(): void;
}

function openPlainFile(path: string) {
  const fd = openSync(path, "r");
  let open = true;
  return {
    stat: () => {
      const stat = fstatSync(fd, { bigint: true });
      if (!stat.isFile()) throw new Error("usage log is not a regular file");
      return stat;
    },
    birthtimeMs: () => Number(fstatSync(fd).birthtimeMs),
    times: () => { const { mtimeMs, ctimeMs } = fstatSync(fd); return { mtimeMs: Number(mtimeMs), ctimeMs: Number(ctimeMs) }; },
    read: (target: Buffer, targetOffset: number, length: number, position: number) => readSync(fd, target, targetOffset, length, position),
    close: () => {
      if (!open) return;
      open = false;
      closeSync(fd);
    },
  };
}
type PlainFile = ReturnType<typeof openPlainFile>;

function openSingleFile(path: string): UsageLedgerFile {
  const file = openPlainFile(path);
  const stat = (): UsageLedgerStat => {
    const { dev, ino, size, birthtimeNs, mtimeNs, ctimeNs } = file.stat();
    return { dev: dev.toString(), ino: ino.toString(), size: Number(size), birthtimeNs, mtimeNs, ctimeNs };
  };
  return {
    path,
    revision() {
      const { dev, ino, size } = stat();
      return { path, dev, ino, birthtimeMs: file.birthtimeMs(), size, ...file.times() };
    },
    stat,
    read: file.read,
    storedBytes: (from, to) => Math.max(0, to - from),
    close: file.close,
  };
}

interface OpenPiece extends LedgerPiece {
  /** One past the last stored byte. */
  end(): number;
  read(target: Buffer, targetOffset: number, length: number, position: number): number;
  close(): void;
}

function openPiece(piece: LedgerPiece, ledgerId: string): OpenPiece {
  if (piece.kind === "pending") {
    const file = openPlainFile(piece.path);
    return {
      ...piece,
      end: () => piece.start + Number(file.stat().size),
      read: (target, targetOffset, length, position) => file.read(target, targetOffset, length, position - piece.start),
      close: file.close,
    };
  }
  let part: LedgerPart | undefined;
  // Opened on first use: most reads want the newest rows only.
  const opened = (): LedgerPart => {
    if (part) return part;
    const candidate = openLedgerPart(piece.path);
    if (candidate.start !== piece.start || candidate.nextStart !== piece.nextStart) {
      candidate.close();
      throw new UsageLedgerIncompleteError(`${piece.path} holds another range than its name says`);
    }
    if (candidate.ledgerId !== ledgerId) {
      candidate.close();
      throw new UsageLedgerIncompleteError(`${piece.path} belongs to another ledger`);
    }
    part = candidate;
    return part;
  };
  return {
    ...piece,
    end: () => opened().end,
    read: (target, targetOffset, length, position) => opened().read(target, targetOffset, length, position),
    close: () => part?.close(),
  };
}

function openSplitLedger(path: string, layout: LedgerLayout): UsageLedgerFile {
  const pieces: OpenPiece[] = [];
  let current: PlainFile | undefined;
  const close = (): void => {
    for (const piece of pieces) piece.close();
    current?.close();
  };
  try {
    const ledgerId = ledgerIdentityText(layout.original);
    for (const piece of layout.pieces) pieces.push(openPiece(piece, ledgerId));
    try {
      current = openPlainFile(path);
    } catch (error) {
      // Right after a rename there is no usage.jsonl until the next request.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  } catch (error) {
    close();
    throw error;
  }
  const { identity, currentStart, base } = layout;
  // Without a usage.jsonl the times say nothing: compressing gives the same rows a file with new ones.
  // The size and the identity show every real change.
  const bornNs = BigInt(Math.round(identity.birthtimeMs * 1e6));
  const size = (): number => currentStart - base + (current ? Number(current.stat().size) : 0);
  return {
    path,
    revision() {
      const times = current?.times() ?? { mtimeMs: identity.birthtimeMs, ctimeMs: identity.birthtimeMs };
      return { path, ...identity, size: size(), ...times };
    },
    stat() {
      const { mtimeNs, ctimeNs } = current?.stat() ?? { mtimeNs: bornNs, ctimeNs: bornNs };
      return { dev: identity.dev, ino: identity.ino, size: size(), birthtimeNs: bornNs, mtimeNs, ctimeNs };
    },
    read(target, targetOffset, length, from) {
      if (length <= 0) return 0;
      const position = from + base;
      if (position >= currentStart) return current ? current.read(target, targetOffset, length, position - currentStart) : 0;
      const piece = pieces.findLast(candidate => candidate.start <= position);
      if (!piece) throw new RangeError("invalid ledger offset");
      const end = piece.end();
      if (position >= end) return fillLedgerGap(target, targetOffset, length, position, end, piece.nextStart);
      const count = piece.read(target, targetOffset, Math.min(length, end - position), position);
      if (count === 0) throw new UsageLedgerIncompleteError(`${piece.path} ended early`);
      return count;
    },
    storedBytes(from, to) {
      const filler = pieces.reduce((sum, piece) => {
        const overlap = Math.min(to + base, piece.nextStart) - Math.max(from + base, piece.end());
        return sum + Math.max(0, overlap);
      }, 0);
      return Math.max(0, to - from - filler);
    },
    close,
  };
}

/** The compactor renames and deletes files; a listing that moved meanwhile is read again. */
const MAX_LAYOUT_ATTEMPTS = 5;

/** Open the ledger. Without any file it throws ENOENT, like the open it replaces. */
export function openUsageLedger(path: string = usageLogPath()): UsageLedgerFile {
  for (let attempt = 1; ; attempt += 1) {
    const last = attempt === MAX_LAYOUT_ATTEMPTS;
    let ledger: UsageLedgerFile | undefined;
    try {
      const layout = readLedgerLayout(path);
      ledger = layout ? openSplitLedger(path, layout) : openSingleFile(path);
      if ((readLedgerLayout(path)?.names ?? "") === (layout?.names ?? "")) return ledger;
      ledger.close();
      if (last) throw new Error("the usage ledger kept moving while it was opened");
    } catch (error) {
      ledger?.close();
      const moved = (error as NodeJS.ErrnoException).code === "ENOENT" && readLedgerLayout(path) !== null;
      if (last || !moved) throw error;
    }
  }
}

export function currentUsageLogRevision(): UsageLogRevision | null {
  let ledger: UsageLedgerFile;
  try {
    ledger = openUsageLedger();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    return ledger.revision();
  } finally {
    ledger.close();
  }
}

/** Row bytes from an offset to the end of the ledger; 0 when there is none. */
export function usageLedgerStoredBytes(from = 0): number {
  let ledger: UsageLedgerFile;
  try {
    ledger = openUsageLedger();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  try {
    return ledger.storedBytes(from, ledger.stat().size);
  } finally {
    ledger.close();
  }
}

/** Whether any row was ever written here, in whatever file it is now. */
export function usageLedgerExists(path: string = usageLogPath()): boolean {
  return statSync(path, { throwIfNoEntry: false }) !== undefined || readLedgerLayout(path) !== null;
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
