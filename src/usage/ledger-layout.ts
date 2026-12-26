/**
 * Where the pieces of a split usage ledger are.
 *
 * The newest rows are always in `usage.jsonl`. Older ones may be in `usage-segments/`, as a renamed
 * plain file that waits for compression (`.pending.jsonl`) or as compressed parts (`.jsonl.zst`).
 * File names alone say which range of the ledger each file covers and which ledger it belongs to, so
 * no list has to be trusted. The manifest adds the one thing the names cannot show: that the first or the
 * last piece is gone. It carries a checksum, because parts before its start count as dropped and are
 * deleted. A lost or damaged manifest only loses that check. While a pending file exists it is the
 * original for its whole range, and parts inside that range are ignored.
 *
 * A renamed file is followed by `USAGE_LEDGER_GAP_BYTES` that belong to it. An append that had already
 * opened the file when it was renamed still lands there. Such late rows sit before rows an index may
 * already have passed, so their number is part of the ledger identity: it changes, and every index is
 * rebuilt once instead of missing them.
 */
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { LedgerPartError, openLedgerPart, type LedgerPart } from "./ledger-part";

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
  /** Whether the manifest names exactly this range. */
  recorded: boolean;
  /** Parts of a range whose plain original is still there. */
  superseded: string[];
  /** Parts before the recorded start, which only wait for deletion. */
  dropped: string[];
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
export const isLedgerPieceName = (name: string): boolean => NAME.test(name);
export const isPendingFileName = (name: string): boolean => NAME.exec(name)?.at(-1) === "pending.jsonl";
const IDENTITY = /^(\d+)_(\d+)_(\d+(?:\.\d+)?)$/;
const offsetText = (offset: number): string => {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError("invalid ledger offset");
  return String(offset).padStart(16, "0");
};
export const ledgerIdentityText = ({ dev, ino, birthtimeMs }: LedgerIdentity): string => `${dev}_${ino}_${birthtimeMs}`;

export function usageSegmentsDir(ledgerPath: string): string {
  return join(dirname(ledgerPath), USAGE_SEGMENTS_DIRNAME);
}

/** `identity` is that of the original file, without late bytes. */
export function pendingFileName(identity: LedgerIdentity, start: number, sizeBeforeRename: number): string {
  return `${offsetText(start)}-${offsetText(start + sizeBeforeRename + USAGE_LEDGER_GAP_BYTES)}.${ledgerIdentityText(identity)}.pending.jsonl`;
}

export function partFileName(identity: LedgerIdentity, start: number, nextStart: number, lateBytes = 0): string {
  return `${offsetText(start)}-${offsetText(nextStart)}${lateBytes > 0 ? `+${lateBytes}` : ""}.${ledgerIdentityText(identity)}.jsonl.zst`;
}

export const LEDGER_MANIFEST_NAME = "manifest.json";

/** The range that must be covered by pieces. Written after a rename, and before old parts are dropped. */
export interface LedgerManifest {
  start: number;
  currentStart: number;
  /** Set shortly before usage.jsonl is replaced by a file that holds every row again. */
  restored?: RestoredHead;
}

/**
 * Recognizes the restored file by its size and first bytes. Those are the oldest rows, which the
 * usage.jsonl it replaces does not have. A file id would not survive a copy of the home.
 */
export interface RestoredHead {
  bytes: number;
  headSha256: string;
  /** Of all `bytes`. Compared before the originals are deleted, because the size and the head prove little. */
  sha256?: string;
  /** How much of each renamed plain file the restored file holds, by file name. */
  plain?: Record<string, number>;
}
const RESTORED_HEAD_BYTES = 64 * 1024;

export function restoredHead(fd: number, bytes: number): RestoredHead {
  const head = Buffer.alloc(Math.min(bytes, RESTORED_HEAD_BYTES));
  let filled = 0;
  while (filled < head.length) {
    const count = readSync(fd, head, filled, head.length - filled, filled);
    if (count <= 0) break;
    filled += count;
  }
  return { bytes, headSha256: createHash("sha256").update(head.subarray(0, filled)).digest("hex") };
}

function holdsRestoredRows(ledgerPath: string, expected: RestoredHead): boolean {
  let fd: number;
  try {
    fd = openSync(ledgerPath, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  try {
    return statSync(ledgerPath).size >= expected.bytes && restoredHead(fd, expected.bytes).headSha256 === expected.headSha256;
  } finally {
    closeSync(fd);
  }
}

/** Whether a restore was announced, and whether it replaced usage.jsonl. Then the pieces are leftovers. */
export function readRestoreMark(ledgerPath: string): { state: "none" | "open" } | { state: "committed"; plain: Record<string, number>; bytes: number; sha256: string | undefined } {
  const restored = readManifest(usageSegmentsDir(ledgerPath))?.restored;
  if (!restored) return { state: "none" };
  const { plain = {}, bytes, sha256 } = restored;
  return holdsRestoredRows(ledgerPath, restored) ? { state: "committed", plain, bytes, sha256 } : { state: "open" };
}

export function ledgerManifestText(identity: LedgerIdentity, { start, currentStart, restored }: LedgerManifest): string {
  const content = { format: 1, ledger: ledgerIdentityText(identity), start, currentStart, ...(restored ? { restored } : {}) };
  return `${JSON.stringify({ ...content, sha256: contentSha256(content) })}\n`;
}

const contentSha256 = (content: object): string => createHash("sha256").update(JSON.stringify(content)).digest("hex");

interface StoredManifest extends LedgerManifest { ledger: string }

/** Null when it is missing or damaged. One that cannot be read now is neither: whoever goes on without it could take a finished restore for a split ledger. */
function readManifest(dir: string): StoredManifest | null {
  let text: string;
  try {
    text = readFileSync(join(dir, LEDGER_MANIFEST_NAME), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const { sha256, ...value } = JSON.parse(text) as Partial<StoredManifest> & { format?: unknown; sha256?: unknown };
    const valid = sha256 === contentSha256(value) && value.format === 1 && typeof value.ledger === "string" && IDENTITY.test(value.ledger)
      && [value.start, value.currentStart].every(offset => Number.isSafeInteger(offset) && offset! >= 0)
      && value.start! <= value.currentStart!;
    if (!valid) return null;
    const { bytes, headSha256, sha256: wholeSha256, plain } = value.restored ?? {};
    const restored = Number.isSafeInteger(bytes) && bytes! > 0 && typeof headSha256 === "string"
      ? { bytes: bytes!, headSha256, sha256: wholeSha256, plain: Object.fromEntries(Object.entries(plain ?? {}).filter(([, size]) => Number.isSafeInteger(size) && size >= 0)) } : undefined;
    return { ledger: value.ledger!, start: value.start!, currentStart: value.currentStart!, ...(restored ? { restored } : {}) };
  } catch {
    return null;
  }
}

/** Opens a compressed piece. A name can be copied, so what the part says about itself has to agree with it. */
export function openLedgerPiece(piece: LedgerPiece, original: LedgerIdentity, fd?: number): LedgerPart {
  const part = openLedgerPart(piece.path, fd);
  const wrong = part.start !== piece.start || part.nextStart !== piece.nextStart ? "holds another range than its name says"
    : part.ledgerId !== ledgerIdentityText(original) ? "belongs to another ledger" : undefined;
  if (wrong === undefined) return part;
  part.close();
  throw new UsageLedgerIncompleteError(`${piece.path} ${wrong}`);
}

/**
 * Whether usage.jsonl looks like a restored file: it starts with the rows of the oldest piece and is long
 * enough for the rows of all of them. A range can end with a gap, which no restored file holds.
 */
function holdsPieces(ledgerPath: string, pieces: readonly LedgerPiece[], original: LedgerIdentity): boolean {
  const piece = pieces[0];
  if (!piece) return false;
  const least = pieces.reduce((sum, { start, nextStart }) => {
    const range = nextStart - start;
    return sum + (range >= USAGE_LEDGER_GAP_BYTES ? range - USAGE_LEDGER_GAP_BYTES : range);
  }, 0);
  let fd: number | undefined;
  let part: LedgerPart | undefined;
  try {
    fd = openSync(ledgerPath, "r");
    part = piece.kind === "part" ? openLedgerPiece(piece, original) : undefined;
    // Of a plain file only what it held when it was renamed: late rows may have come after the restore.
    const bytes = part ? part.end - part.start : piece.nextStart - piece.start - USAGE_LEDGER_GAP_BYTES;
    if (bytes === 0 || fstatSync(fd).size < Math.max(bytes, least)) return false;
    const head = Buffer.alloc(Math.min(bytes, RESTORED_HEAD_BYTES));
    if (part) {
      for (let filled = 0; filled < head.length;) {
        const count = part.read(head, filled, head.length - filled, part.start + filled);
        if (count <= 0) return false;
        filled += count;
      }
    } else {
      const plain = openSync(piece.path, "r");
      try { if (readSync(plain, head, 0, head.length, 0) !== head.length) return false; } finally { closeSync(plain); }
    }
    return restoredHead(fd, head.length).headSha256 === createHash("sha256").update(head).digest("hex");
  } catch (error) {
    // Reading the damaged part reports it.
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof LedgerPartError) return false;
    throw error;
  } finally {
    part?.close();
    if (fd !== undefined) closeSync(fd);
  }
}

function endsWithLineFeed(path: string, size: number): boolean {
  const fd = openSync(path, "r");
  try {
    const last = Buffer.alloc(1);
    return readSync(fd, last, 0, 1, size - 1) === 1 && last[0] === LF;
  } finally {
    closeSync(fd);
  }
}

function pendingLateBytes(path: string, start: number, nextStart: number, allowOverflow: boolean): number {
  const { size } = statSync(path);
  const end = start + size;
  if (end < nextStart - USAGE_LEDGER_GAP_BYTES) throw new UsageLedgerIncompleteError(`${path} is shorter than when it was renamed`);
  // A full gap leaves no room for the LF that ends a row that was cut off.
  if (!allowOverflow && (end > nextStart || (end === nextStart && !endsWithLineFeed(path, size)))) {
    throw new UsageLedgerIncompleteError(`${path} grew by more than it may after it was renamed. Its rows are still there; run \`${USAGE_LEDGER_RESTORE_COMMAND}\` to put them back`);
  }
  return lateLedgerBytes(end, nextStart);
}

/** How much of a renamed file that ends at `end` was written after the rename. */
export function lateLedgerBytes(end: number, nextStart: number): number {
  return Math.max(0, end - (nextStart - USAGE_LEDGER_GAP_BYTES));
}

/**
 * The pieces before `usage.jsonl`, or null when the ledger is that one file. `allowOverflow` is for the
 * restore, which reads whole files and not offsets.
 */
export function readLedgerLayout(ledgerPath: string, { allowOverflow = false }: { allowOverflow?: boolean } = {}): LedgerLayout | null {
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
  if (stored?.restored && holdsRestoredRows(ledgerPath, stored.restored)) return null;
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
  const parts = found.filter(piece => piece.kind === "part");
  const isDropped = (piece: LedgerPiece): boolean => piece.nextStart <= (manifest?.start ?? 0);
  const isSuperseded = (piece: LedgerPiece): boolean => pending.some(plain => piece.start >= plain.start && piece.nextStart <= plain.nextStart);
  const pieces: LedgerPiece[] = [
    ...pending.map(piece => ({ ...piece, lateBytes: pendingLateBytes(piece.path, piece.start, piece.nextStart, allowOverflow) })),
    ...parts.filter(piece => !isDropped(piece) && !isSuperseded(piece)),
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
  // Without its record a finished restore looks like a split ledger, and every row would count twice.
  if (!manifest && holdsPieces(ledgerPath, pieces, original)) {
    throw new UsageLedgerIncompleteError(`usage.jsonl was restored, but ${join(dir, LEDGER_MANIFEST_NAME)}, which records that, is missing or damaged. Stop OpenCodex and move ${dir} to another place. Keep it: rows that arrived during the restore can be in it`);
  }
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
    recorded: manifest !== null && manifest.start === base && manifest.currentStart === currentStart,
    superseded: parts.filter(isSuperseded).map(piece => piece.path),
    dropped: parts.filter(piece => isDropped(piece) && !isSuperseded(piece)).map(piece => piece.path),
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
