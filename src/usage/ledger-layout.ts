/**
 * Where the pieces of a split usage ledger are.
 *
 * The newest rows are always in `usage.jsonl`. Older ones may be in `usage-segments/`, as a renamed
 * plain file that waits for compression (`.pending.jsonl`) or as compressed parts (`.jsonl.zst`).
 * File names alone say which range of the ledger each file covers and which ledger it belongs to, so
 * no list has to be trusted. The manifest adds the one thing the names cannot show: that the first or the
 * last piece is gone. A lost or damaged manifest only loses that check. While a pending file exists it is the original for its whole range, and
 * parts inside that range are ignored.
 *
 * A renamed file is followed by `USAGE_LEDGER_GAP_BYTES` that belong to it. An append that had already
 * opened the file when it was renamed still lands there. Such late rows sit before rows an index may
 * already have passed, so their number is part of the ledger identity: it changes, and every index is
 * rebuilt once instead of missing them.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

export const USAGE_SEGMENTS_DIRNAME = "usage-segments";
/** The largest row the ledger accepts, without its LF. Every reader skips a longer one. */
export const USAGE_LEDGER_MAX_ROW_BYTES = 1024 * 1024;
export const USAGE_LEDGER_GAP_BYTES = 4 * 1024 * 1024;
export const USAGE_LEDGER_RESTORE_COMMAND = "ocx storage ledger restore";

export interface LedgerIdentity {
  dev: string;
  ino: string;
  birthtimeMs: number;
}

export interface LedgerPiece {
  kind: "pending" | "part";
  path: string;
  start: number;
  nextStart: number;
  /** Bytes appended after the rename. */
  lateBytes: number;
}

export interface LedgerLayout {
  /** Of the original file, without the marks below. New files are named after it. */
  original: LedgerIdentity;
  /** What readers see: marked when late rows arrived or old parts were dropped, so indexes rebuild. */
  identity: LedgerIdentity;
  /** Contiguous, oldest first. */
  pieces: LedgerPiece[];
  /** Offset of the oldest stored byte. Readers count from here. */
  base: number;
  /** Offset of the first byte of `usage.jsonl`. */
  currentStart: number;
  /** The directory listing and manifest this was read from; a change means the layout moved. */
  names: string;
}

/** Rows are missing or cannot be placed. Reads fail instead of reporting smaller totals. */
export class UsageLedgerIncompleteError extends Error {
  readonly code = "usage_ledger_incomplete";
  constructor(reason: string) {
    super(`usage history is incomplete: ${reason}`);
    this.name = "UsageLedgerIncompleteError";
  }
}

const NAME = /^(\d{16})-(\d{16})(?:\+(\d+))?\.(\d+)_(\d+)_(\d+(?:\.\d+)?)\.(pending\.jsonl|jsonl\.zst)$/;
const IDENTITY = /^(\d+)_(\d+)_(\d+(?:\.\d+)?)$/;
const offsetText = (offset: number): string => {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError("invalid ledger offset");
  return String(offset).padStart(16, "0");
};
const identityText = ({ dev, ino, birthtimeMs }: LedgerIdentity): string => `${dev}_${ino}_${birthtimeMs}`;

export function usageSegmentsDir(ledgerPath: string): string {
  return join(dirname(ledgerPath), USAGE_SEGMENTS_DIRNAME);
}

/** `identity` is that of the original file, without late bytes. */
export function pendingFileName(identity: LedgerIdentity, start: number, sizeBeforeRename: number): string {
  return `${offsetText(start)}-${offsetText(start + sizeBeforeRename + USAGE_LEDGER_GAP_BYTES)}.${identityText(identity)}.pending.jsonl`;
}

export function partFileName(identity: LedgerIdentity, start: number, nextStart: number, lateBytes = 0): string {
  return `${offsetText(start)}-${offsetText(nextStart)}${lateBytes > 0 ? `+${lateBytes}` : ""}.${identityText(identity)}.jsonl.zst`;
}

export const LEDGER_MANIFEST_NAME = "manifest.json";

/** The range that must be covered by pieces. Written after a rename, and before old parts are dropped. */
export interface LedgerManifest {
  start: number;
  currentStart: number;
}

export function ledgerManifestText(identity: LedgerIdentity, { start, currentStart }: LedgerManifest): string {
  return `${JSON.stringify({ format: 1, ledger: identityText(identity), start, currentStart })}\n`;
}

interface StoredManifest extends LedgerManifest { ledger: string }

function readManifest(dir: string): StoredManifest | null {
  try {
    const value = JSON.parse(readFileSync(join(dir, LEDGER_MANIFEST_NAME), "utf8")) as Partial<StoredManifest> & { format?: unknown };
    const valid = value.format === 1 && typeof value.ledger === "string" && IDENTITY.test(value.ledger)
      && [value.start, value.currentStart].every(offset => Number.isSafeInteger(offset) && offset! >= 0)
      && value.start! <= value.currentStart!;
    return valid ? { ledger: value.ledger!, start: value.start!, currentStart: value.currentStart! } : null;
  } catch {
    return null;
  }
}

function pendingLateBytes(path: string, start: number, nextStart: number): number {
  const end = start + statSync(path).size;
  if (end > nextStart) {
    throw new UsageLedgerIncompleteError(`${path} grew by more than it may after it was renamed. Its rows are still there; run \`${USAGE_LEDGER_RESTORE_COMMAND}\` to put them back`);
  }
  return Math.max(0, end - (nextStart - USAGE_LEDGER_GAP_BYTES));
}

/** The pieces before `usage.jsonl`, or null when the ledger is that one file. */
export function readLedgerLayout(ledgerPath: string): LedgerLayout | null {
  const dir = usageSegmentsDir(ledgerPath);
  let listing: string[];
  try {
    listing = readdirSync(dir).filter(name => NAME.test(name)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const stored = readManifest(dir);
  if (listing.length === 0 && stored === null) return null;
  let owner = listing.length === 0 ? stored!.ledger : undefined;
  const found = listing.map(name => {
    const [, start, nextStart, late, dev, ino, birthtime, kind] = NAME.exec(name)!;
    owner ??= `${dev}_${ino}_${birthtime}`;
    if (owner !== `${dev}_${ino}_${birthtime}`) throw new UsageLedgerIncompleteError(`${dir} holds parts of different ledgers`);
    return { kind: kind === "jsonl.zst" ? "part" as const : "pending" as const, path: join(dir, name), start: Number(start), nextStart: Number(nextStart), lateBytes: Number(late ?? 0) };
  });
  // A manifest of another ledger says nothing about these files.
  const manifest = stored?.ledger === owner ? stored : null;
  const [, dev, ino, birthtime] = IDENTITY.exec(owner!)!;
  const original: LedgerIdentity = { dev: dev!, ino: ino!, birthtimeMs: Number(birthtime) };
  const pending = found.filter(piece => piece.kind === "pending");
  const pieces: LedgerPiece[] = [
    ...pending.map(piece => ({ ...piece, lateBytes: pendingLateBytes(piece.path, piece.start, piece.nextStart) })),
    // Parts before the recorded start were dropped by the size limit and only wait for deletion.
    ...found.filter(piece => piece.kind === "part" && piece.nextStart > (manifest?.start ?? 0)
      && !pending.some(original => piece.start >= original.start && piece.nextStart <= original.nextStart)),
  ].sort((a, b) => a.start - b.start);
  pieces.forEach((piece, index) => {
    if (piece.nextStart <= piece.start) throw new UsageLedgerIncompleteError(`${piece.path} has an impossible range`);
    const previous = pieces[index - 1];
    if (previous && previous.nextStart !== piece.start) {
      throw new UsageLedgerIncompleteError(previous.nextStart < piece.start
        ? `the part between offsets ${previous.nextStart} and ${piece.start} is missing in ${dir}`
        : `${previous.path} and ${piece.path} overlap`);
    }
  });
  const missing = (from: number, to: number) => new UsageLedgerIncompleteError(`the part between offsets ${from} and ${to} is missing in ${dir}`);
  const first = pieces[0]?.start ?? manifest!.currentStart;
  const currentStart = pieces.at(-1)?.nextStart ?? manifest!.start;
  if (manifest && first > manifest.start) throw missing(manifest.start, first);
  // A newer rename may not be recorded yet, so only a shorter ledger is wrong.
  if (manifest && currentStart < manifest.currentStart) throw missing(currentStart, manifest.currentStart);
  const lateBytes = pieces.reduce((sum, piece) => sum + piece.lateBytes, 0);
  const base = pieces[0]?.start ?? currentStart;
  const marks = `${lateBytes > 0 ? `+${lateBytes}` : ""}${base > 0 ? `-${base}` : ""}`;
  return {
    original,
    identity: { ...original, ino: original.ino + marks },
    base,
    pieces,
    currentStart,
    names: `${listing.join("\n")}\n${JSON.stringify(manifest)}`,
  };
}

const FILLER_LINE_BYTES = 64 * 1024;
const LF = 0x0a;
const SPACE = 0x20;

/**
 * The bytes a reader sees between the last row of a piece and the next piece: an LF, which ends a row
 * that was cut off, and then blank lines. All readers skip those.
 */
export function fillLedgerGap(target: Buffer, targetOffset: number, length: number, position: number, dataEnd: number, nextStart: number): number {
  const count = Math.min(length, nextStart - position, target.length - targetOffset);
  if (count <= 0) return 0;
  target.fill(SPACE, targetOffset, targetOffset + count);
  const put = (at: number): void => { if (at >= position && at < position + count) target[targetOffset + at - position] = LF; };
  put(dataEnd);
  put(nextStart - 1);
  const first = nextStart - 1 - Math.floor((nextStart - 1 - position) / FILLER_LINE_BYTES) * FILLER_LINE_BYTES;
  for (let at = first; at < position + count; at += FILLER_LINE_BYTES) put(at);
  return count;
}
