/**
 * One compressed part of the usage ledger.
 *
 * A part holds a range of the ledger as independent zstd frames of about 256 KiB, each cut at a line
 * end, so one row can be read by decompressing one frame. After the frames come two zstd skippable
 * frames: a description of the part and a fixed-size footer that locates it. Decompressors ignore
 * both, so `zstd -dc` prints exactly the original lines. A part describes itself completely: the list
 * of parts can be rebuilt from the files alone.
 *
 * Reading fails closed. A frame has to pass its checksum and decompress to exactly its recorded
 * length; nothing shorter or longer is ever returned.
 */
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, writeSync } from "node:fs";
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { flushFileToDisk } from "../lib/durable-sync";

export const LEDGER_PART_FRAME_BYTES = 256 * 1024;
/** A row longer than a frame gets its own; anything beyond this is not a ledger. */
const MAX_FRAME_BYTES = 64 * 1024 * 1024;
const PART_FORMAT = 1;
const COMPRESSION_LEVEL = 3;
const DESCRIPTION_MAGIC = 0x184d2a50;
const FOOTER_MAGIC = 0x184d2a5f;
const FOOTER_TAG = Buffer.from("OCXLEDG1", "latin1");
const FOOTER_BYTES = 8 + 16;
const MAX_DESCRIPTION_BYTES = 16 * 1024 * 1024;
const CACHED_FRAMES = 4;

/** Where a part belongs. Offsets are ledger offsets, not positions in any file. */
export interface LedgerPartRange {
  ledgerId: string;
  start: number;
  /** One past the last byte the part holds. */
  end: number;
  /** Where the ledger continues: `end`, or further on when this part closes a renamed file. */
  nextStart: number;
}

interface LedgerPartDescription extends LedgerPartRange {
  format: number;
  /** Of the original bytes. */
  sha256: string;
  /** Compressed and original length of each frame, in order. */
  frames: Array<[number, number]>;
}

/** The part cannot be trusted. Its rows are missing from the ledger until it is restored. */
export class LedgerPartError extends Error {
  readonly code = "usage_ledger_part_damaged";
  constructor(readonly path: string, reason: string) {
    super(`usage history is incomplete: ${path} ${reason}`);
    this.name = "LedgerPartError";
  }
}

/** Reads original bytes at a ledger offset; 0 means there are none. */
export type LedgerRead = (target: Buffer, targetOffset: number, length: number, position: number) => number;

function readFully(read: LedgerRead, target: Buffer, length: number, position: number): number {
  let filled = 0;
  while (filled < length) {
    const count = read(target, filled, length - filled, position + filled);
    if (count <= 0) break;
    filled += count;
  }
  return filled;
}

/** A disk that keeps taking nothing must not hold this up forever. */
export function writeFully(fd: number, bytes: Uint8Array, position?: number): void {
  for (let written = 0; written < bytes.length;) {
    const count = writeSync(fd, bytes, written, bytes.length - written, position === undefined ? null : position + written);
    if (count <= 0) throw new Error("the disk took nothing. It may be full");
    written += count;
  }
}

function skippableFrame(magic: number, content: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32LE(magic, 0);
  header.writeUInt32LE(content.length, 4);
  return Buffer.concat([header, content]);
}

/** The next frame: whole lines up to about 256 KiB, one longer line, or what is left at the end. */
function nextFrame(read: LedgerRead, position: number, end: number): Buffer {
  for (let size = LEDGER_PART_FRAME_BYTES; ; size *= 2) {
    const length = Math.min(size, end - position);
    const bytes = Buffer.allocUnsafe(length);
    if (readFully(read, bytes, length, position) !== length) throw new Error("the ledger ended while it was compressed");
    if (position + length === end) return bytes;
    const lineEnd = bytes.lastIndexOf(0x0a);
    if (lineEnd >= 0) return bytes.subarray(0, lineEnd + 1);
    if (size >= MAX_FRAME_BYTES) throw new Error("a ledger row is too long to compress");
  }
}

/**
 * Write the range to a new file and flush it. The file is only a candidate: publish it after
 * `verifyLedgerPart` has read it back. `pause` runs between frames.
 */
export async function writeLedgerPart(
  path: string, range: LedgerPartRange, read: LedgerRead, pause: (bytesDone: number) => Promise<void> = async () => {},
): Promise<{ originalBytes: number; storedBytes: number }> {
  if (!(range.start < range.end && range.end <= range.nextStart)) throw new RangeError("invalid ledger part range");
  // Owner-only from the first byte, and never over an existing file.
  const fd = openSync(path, "wx", 0o600);
  try {
    const hash = createHash("sha256");
    const frames: LedgerPartDescription["frames"] = [];
    let storedBytes = 0;
    for (let position = range.start; position < range.end;) {
      const original = nextFrame(read, position, range.end);
      hash.update(original);
      const compressed = zstdCompressSync(original, {
        params: { [constants.ZSTD_c_compressionLevel]: COMPRESSION_LEVEL, [constants.ZSTD_c_checksumFlag]: 1 },
      });
      writeFully(fd, compressed);
      frames.push([compressed.length, original.length]);
      storedBytes += compressed.length;
      position += original.length;
      await pause(position - range.start);
    }
    const { ledgerId, start, end, nextStart } = range;
    const description = Buffer.from(JSON.stringify({
      format: PART_FORMAT, ledgerId, start, end, nextStart, sha256: hash.digest("hex"), frames,
    } satisfies LedgerPartDescription));
    if (description.length > MAX_DESCRIPTION_BYTES) throw new Error("a ledger part has too many frames");
    const footer = Buffer.alloc(16);
    footer.writeUInt32LE(description.length, 0);
    footer.writeUInt32LE(Bun.hash.xxHash32(description), 4);
    FOOTER_TAG.copy(footer, 8);
    const tail = Buffer.concat([skippableFrame(DESCRIPTION_MAGIC, description), skippableFrame(FOOTER_MAGIC, footer)]);
    writeFully(fd, tail);
    flushFileToDisk(fd);
    return { originalBytes: end - start, storedBytes: storedBytes + tail.length };
  } finally {
    closeSync(fd);
  }
}

export interface LedgerPart extends LedgerPartRange {
  readonly path: string;
  readonly sha256: string;
  readonly storedBytes: number;
  read: LedgerRead;
  close(): void;
}

function isDescription(value: unknown): value is LedgerPartDescription {
  if (value === null || typeof value !== "object") return false;
  const part = value as Partial<LedgerPartDescription>;
  const offsets = [part.start, part.end, part.nextStart];
  return part.format === PART_FORMAT
    && typeof part.ledgerId === "string" && part.ledgerId !== ""
    && typeof part.sha256 === "string" && /^[0-9a-f]{64}$/.test(part.sha256)
    && offsets.every(offset => Number.isSafeInteger(offset) && offset! >= 0)
    && part.start! < part.end! && part.end! <= part.nextStart!
    && Array.isArray(part.frames) && part.frames.every(frame => Array.isArray(frame) && frame.length === 2
      && frame.every(length => Number.isSafeInteger(length) && length > 0) && frame[1]! <= MAX_FRAME_BYTES);
}

function readDescription(path: string, fd: number, size: number): LedgerPartDescription {
  const at: LedgerRead = (target, offset, length, position) => readSync(fd, target, offset, length, position);
  const footer = Buffer.alloc(FOOTER_BYTES);
  if (size < FOOTER_BYTES || readFully(at, footer, FOOTER_BYTES, size - FOOTER_BYTES) !== FOOTER_BYTES
    || footer.readUInt32LE(0) !== FOOTER_MAGIC || footer.readUInt32LE(4) !== 16
    || !footer.subarray(16).equals(FOOTER_TAG)) throw new LedgerPartError(path, "has no valid end");
  const length = footer.readUInt32LE(8);
  const position = size - FOOTER_BYTES - length;
  if (length > MAX_DESCRIPTION_BYTES || position < 8) throw new LedgerPartError(path, "has an invalid description");
  const bytes = Buffer.alloc(length);
  // Without a valid header in front of it, `zstd -dc` could not skip the description.
  const header = Buffer.alloc(8);
  if (readFully(at, header, 8, position - 8) !== 8 || header.readUInt32LE(0) !== DESCRIPTION_MAGIC || header.readUInt32LE(4) !== length
    || readFully(at, bytes, length, position) !== length || Bun.hash.xxHash32(bytes) !== footer.readUInt32LE(12)) {
    throw new LedgerPartError(path, "has a damaged description");
  }
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")); } catch { /* reported below */ }
  if (!isDescription(value)) throw new LedgerPartError(path, "has an unknown description");
  let stored = 0;
  let original = 0;
  for (const [compressedLength, originalLength] of value.frames) { stored += compressedLength; original += originalLength; }
  if (stored !== position - 8 || original !== value.end - value.start) throw new LedgerPartError(path, "does not match its description");
  return value;
}

/** Takes over `fd`, also when it throws. */
export function openLedgerPart(path: string, fd: number = openSync(path, "r")): LedgerPart {
  try {
    const size = fstatSync(fd).size;
    const { ledgerId, start, end, nextStart, sha256, frames } = readDescription(path, fd, size);
    // Position of each frame in the file and in the ledger.
    const stored = new Float64Array(frames.length + 1);
    const original = new Float64Array(frames.length + 1);
    original[0] = start;
    frames.forEach(([compressedLength, originalLength], index) => {
      stored[index + 1] = stored[index]! + compressedLength;
      original[index + 1] = original[index]! + originalLength;
    });
    const recent = new Map<number, Buffer>();
    const frameAt = (index: number): Buffer => {
      let bytes = recent.get(index);
      if (bytes) {
        recent.delete(index);
      } else {
        const [compressedLength, originalLength] = frames[index]!;
        const compressed = Buffer.allocUnsafe(compressedLength);
        const count = readFully((target, offset, length, position) => readSync(fd, target, offset, length, position), compressed, compressedLength, stored[index]!);
        if (count !== compressedLength) throw new LedgerPartError(path, "is shorter than it was");
        try {
          bytes = zstdDecompressSync(compressed, { maxOutputLength: originalLength });
        } catch {
          throw new LedgerPartError(path, `has a damaged frame at offset ${original[index]!}`);
        }
        if (bytes.length !== originalLength) throw new LedgerPartError(path, `has a frame of the wrong length at offset ${original[index]!}`);
        if (recent.size >= CACHED_FRAMES) recent.delete(recent.keys().next().value!);
      }
      recent.set(index, bytes);
      return bytes;
    };
    let open = true;
    return {
      path, ledgerId, start, end, nextStart, sha256, storedBytes: size,
      read(target, targetOffset, length, position) {
        if (position < start || position >= end || length <= 0) return 0;
        let low = 0;
        let high = frames.length - 1;
        while (low < high) {
          const middle = (low + high + 1) >> 1;
          if (original[middle]! <= position) low = middle; else high = middle - 1;
        }
        const bytes = frameAt(low);
        const from = position - original[low]!;
        return bytes.copy(target, targetOffset, from, Math.min(bytes.length, from + length));
      },
      close() {
        if (!open) return;
        open = false;
        recent.clear();
        closeSync(fd);
      },
    };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/**
 * Read a written part back and compare every byte with the original. Only a part that passed may
 * stand in for its original.
 */
export async function verifyLedgerPart(
  path: string, expected: LedgerPartRange, readOriginal: LedgerRead, pause: (bytesDone: number) => Promise<void> = async () => {},
): Promise<void> {
  const part = openLedgerPart(path);
  try {
    if (part.ledgerId !== expected.ledgerId || part.start !== expected.start || part.end !== expected.end || part.nextStart !== expected.nextStart) {
      throw new LedgerPartError(path, "describes another range");
    }
    const hash = createHash("sha256");
    const restored = Buffer.allocUnsafe(LEDGER_PART_FRAME_BYTES);
    const original = Buffer.allocUnsafe(LEDGER_PART_FRAME_BYTES);
    for (let position = part.start; position < part.end;) {
      const length = Math.min(LEDGER_PART_FRAME_BYTES, part.end - position);
      if (readFully(part.read, restored, length, position) !== length
        || readFully(readOriginal, original, length, position) !== length
        || !restored.subarray(0, length).equals(original.subarray(0, length))) {
        throw new LedgerPartError(path, `differs from the original near offset ${position}`);
      }
      hash.update(restored.subarray(0, length));
      position += length;
      await pause(position - part.start);
    }
    if (hash.digest("hex") !== part.sha256) throw new LedgerPartError(path, "does not match its checksum");
  } finally {
    part.close();
  }
}
