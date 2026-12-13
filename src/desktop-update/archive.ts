/**
 * Unpacking the macOS app archive for `ocx update --desktop` (#8246).
 *
 * The archive's signature binds bytes, not a version or a shape, so it is unpacked by this
 * bounded extractor rather than a system tar: only regular files and directories under the one
 * `OpenCodex.app/` root are admitted (no links, devices or FIFOs; no absolute, empty, `.` or
 * `..` component; no duplicate path), every header checksum must hold, permission bits are
 * reduced to 0755/0644, and entry count and unpacked size are capped. Files are created
 * exclusively inside a private directory this operation just made, so nothing outside it can be
 * written, overwritten or reached through a link.
 */
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createGunzip } from "node:zlib";
import { Readable } from "node:stream";

export const ARCHIVE_ROOT = "OpenCodex.app";
export const ARCHIVE_LIMITS = Object.freeze({
  maxEntries: 20_000,
  maxUnpackedBytes: 2 * 1024 * 1024 * 1024,
  maxPathBytes: 1024,
  maxComponentBytes: 255,
  maxLongNameBytes: 4096,
  maxPaxBytes: 64 * 1024,
});

export class ArchiveRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArchiveRefusal";
  }
}

export interface ArchiveSink {
  mkdir(path: string): void;
  /** Create a new file exclusively and return a writer for it. */
  create(path: string, mode: number): { write(bytes: Uint8Array): void; close(): void };
}

/** The production sink: real directories and exclusively created files under `destination`. */
export function directorySink(destination: string): ArchiveSink {
  return {
    mkdir: path => mkdirSync(join(destination, path), { mode: 0o755 }),
    create: (path, mode) => {
      const fd = openSync(join(destination, path), "wx", mode);
      return {
        write: bytes => { let offset = 0; while (offset < bytes.byteLength) offset += writeSync(fd, bytes, offset); },
        close: () => closeSync(fd),
      };
    },
  };
}

const BLOCK = 512;
const decoder = new TextDecoder("utf-8", { fatal: true });

function text(bytes: Uint8Array): string {
  const end = bytes.indexOf(0);
  try { return decoder.decode(end === -1 ? bytes : bytes.subarray(0, end)); }
  catch { throw new ArchiveRefusal("an archive name is not UTF-8"); }
}

function octal(bytes: Uint8Array, field: string): number {
  if (bytes[0]! & 0x80) throw new ArchiveRefusal(`the archive uses a binary ${field} field`);
  const value = text(bytes).trim();
  if (!/^[0-7]{1,12}$/.test(value)) throw new ArchiveRefusal(`the archive has an invalid ${field} field`);
  return Number.parseInt(value, 8);
}

function checksumHolds(header: Uint8Array): boolean {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i]!;
  try { return octal(header.subarray(148, 156), "checksum") === sum; } catch { return false; }
}

function paxPath(data: Uint8Array): string | null {
  let path: string | null = null;
  let offset = 0;
  while (offset < data.byteLength) {
    // Each record is "<decimal byte length> <key>=<value>\n", the length counting the whole record.
    const space = data.indexOf(0x20, offset);
    const digits = space > offset ? text(data.subarray(offset, space)) : "";
    const length = /^[0-9]{1,6}$/.test(digits) ? Number(digits) : Number.NaN;
    if (!Number.isSafeInteger(length) || length <= space - offset + 1 || offset + length > data.byteLength || data[offset + length - 1] !== 0x0a) {
      throw new ArchiveRefusal("an extended header record is malformed");
    }
    let record: string;
    try { record = decoder.decode(data.subarray(space + 1, offset + length - 1)); }
    catch { throw new ArchiveRefusal("an extended header is not UTF-8"); }
    const equals = record.indexOf("=");
    if (equals <= 0) throw new ArchiveRefusal("an extended header record is malformed");
    if (record.slice(0, equals) === "path") path = record.slice(equals + 1);
    offset += length;
  }
  return path;
}

/** Validate an entry path and return it without a trailing slash. */
export function admitArchivePath(raw: string): string {
  const path = raw.endsWith("/") ? raw.slice(0, -1) : raw;
  if (new TextEncoder().encode(path).byteLength > ARCHIVE_LIMITS.maxPathBytes) throw new ArchiveRefusal("an archive path is too long");
  const parts = path.split("/");
  if (parts[0] !== ARCHIVE_ROOT) throw new ArchiveRefusal(`an archive entry is outside ${ARCHIVE_ROOT}/`);
  for (const part of parts) {
    if (part === "" || part === "." || part === ".." || part.includes("\\") || part.includes("\0")
      || new TextEncoder().encode(part).byteLength > ARCHIVE_LIMITS.maxComponentBytes) {
      throw new ArchiveRefusal("an archive path has an unsafe component");
    }
  }
  return path;
}

/**
 * Incremental tar reader: `push` decompressed bytes in order, then `finish`. Creates entries
 * through `sink` as their headers and data arrive.
 */
export class TarExtractor {
  private pending: Uint8Array[] = [];
  private pendingBytes = 0;
  private state: { kind: "header" } | { kind: "data"; left: number; pad: number; file: ReturnType<ArchiveSink["create"]> | null; meta: "L" | "x" | null; buffer: Uint8Array[] } | { kind: "end" } = { kind: "header" };
  private nextName: string | null = null;
  private seen = new Set<string>();
  private directories = new Set<string>();
  private entries = 0;
  private unpacked = 0;

  constructor(private readonly sink: ArchiveSink) {}

  push(chunk: Uint8Array): void {
    if (this.state.kind === "end") {
      if (chunk.some(byte => byte !== 0)) throw new ArchiveRefusal("the archive has data after its end");
      return;
    }
    this.pending.push(chunk);
    this.pendingBytes += chunk.byteLength;
    this.drain();
  }

  finish(): void {
    if (this.state.kind === "data") throw new ArchiveRefusal("the archive is truncated");
    if (this.pendingBytes !== 0 && this.state.kind !== "end") throw new ArchiveRefusal("the archive is truncated");
    if (!this.directories.has(ARCHIVE_ROOT)) throw new ArchiveRefusal(`the archive has no ${ARCHIVE_ROOT} directory`);
  }

  private take(count: number): Uint8Array {
    const out = new Uint8Array(count);
    let filled = 0;
    while (filled < count) {
      const head = this.pending[0]!;
      const used = Math.min(head.byteLength, count - filled);
      out.set(head.subarray(0, used), filled);
      filled += used;
      if (used === head.byteLength) this.pending.shift();
      else this.pending[0] = head.subarray(used);
    }
    this.pendingBytes -= count;
    return out;
  }

  private drain(): void {
    for (;;) {
      const state = this.state;
      if (state.kind === "end") {
        const rest = this.take(this.pendingBytes);
        if (rest.some(byte => byte !== 0)) throw new ArchiveRefusal("the archive has data after its end");
        return;
      }
      if (state.kind === "header") {
        if (this.pendingBytes < BLOCK) return;
        this.header(this.take(BLOCK));
        continue;
      }
      if (state.left > 0) {
        if (this.pendingBytes === 0) return;
        const chunk = this.take(Math.min(state.left, this.pendingBytes));
        state.left -= chunk.byteLength;
        if (state.file) state.file.write(chunk);
        else state.buffer.push(chunk);
        if (state.left > 0) return;
      }
      if (this.pendingBytes < state.pad) return;
      this.take(state.pad);
      if (state.file) state.file.close();
      if (state.meta) {
        const data = Buffer.concat(state.buffer);
        const name = state.meta === "L" ? text(data) : paxPath(data);
        if (name !== null) this.nextName = name;
      }
      this.state = { kind: "header" };
    }
  }

  private header(block: Uint8Array): void {
    if (block.every(byte => byte === 0)) {
      if (this.nextName !== null) throw new ArchiveRefusal("the archive ends inside an entry");
      this.state = { kind: "end" };
      return;
    }
    if (!checksumHolds(block)) throw new ArchiveRefusal("an archive header checksum does not match");
    // POSIX ustar is "ustar\0" + "00"; the GNU form the release archive uses is "ustar  \0".
    const magic = String.fromCharCode(...block.subarray(257, 265));
    const posix = magic === "ustar\u000000";
    if (!posix && magic !== "ustar  \u0000") throw new ArchiveRefusal("the archive is not a ustar archive");
    const type = String.fromCharCode(block[156]!);
    const size = octal(block.subarray(124, 136), "size");
    const pad = (BLOCK - (size % BLOCK)) % BLOCK;
    if (++this.entries > ARCHIVE_LIMITS.maxEntries) throw new ArchiveRefusal("the archive has too many entries");
    if (type === "L" || type === "x") {
      if (this.nextName !== null) throw new ArchiveRefusal("the archive has two name records for one entry");
      if (size > (type === "L" ? ARCHIVE_LIMITS.maxLongNameBytes : ARCHIVE_LIMITS.maxPaxBytes)) throw new ArchiveRefusal("an archive name record is too large");
      this.state = { kind: "data", left: size, pad, file: null, meta: type, buffer: [] };
      return;
    }
    const prefix = posix ? text(block.subarray(345, 500)) : "";
    const raw = this.nextName ?? (prefix ? `${prefix}/${text(block.subarray(0, 100))}` : text(block.subarray(0, 100)));
    this.nextName = null;
    const path = admitArchivePath(raw);
    if (this.seen.has(path)) throw new ArchiveRefusal("the archive names one path twice");
    this.seen.add(path);
    const parent = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : null;
    if (parent !== null && !this.directories.has(parent)) throw new ArchiveRefusal("an archive entry precedes its directory");
    if (type === "5") {
      if (size !== 0) throw new ArchiveRefusal("an archive directory has data");
      this.sink.mkdir(path);
      this.directories.add(path);
      this.state = { kind: "header" };
      return;
    }
    if (type !== "0" && type !== "\0") throw new ArchiveRefusal("the archive has an entry that is not a file or directory");
    if (parent === null) throw new ArchiveRefusal(`an archive file is outside ${ARCHIVE_ROOT}/`);
    this.unpacked += size;
    if (this.unpacked > ARCHIVE_LIMITS.maxUnpackedBytes) throw new ArchiveRefusal("the archive unpacks beyond the size cap");
    const mode = octal(block.subarray(100, 108), "mode") & 0o111 ? 0o755 : 0o644;
    this.state = { kind: "data", left: size, pad, file: this.sink.create(path, mode), meta: null, buffer: [] };
  }
}

/** Gunzip and unpack `archive` through `sink`; throws {@link ArchiveRefusal} on any violation. */
export async function extractAppArchive(archive: Uint8Array, sink: ArchiveSink): Promise<void> {
  const extractor = new TarExtractor(sink);
  const stream = Readable.from([Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength)]).pipe(createGunzip());
  try {
    for await (const chunk of stream) extractor.push(chunk as Uint8Array);
  } catch (error) {
    if (error instanceof ArchiveRefusal) throw error;
    throw new ArchiveRefusal(`the archive could not be decompressed (${error instanceof Error ? error.message : String(error)})`);
  }
  extractor.finish();
}
