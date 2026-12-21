import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const HEADER_SIZE = 32;
const LC_UUID = 0x1b;
const FAT_MAGIC = new Set([0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca]);

/** Rewrite the sole UUID in a little-endian thin Mach-O 64; malformed inputs fail without mutation. */
export function rewriteMachOUuid(bytes: Uint8Array, product: string, version: string, arch: string): string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 4) throw new Error("file is too short for a Mach-O magic");
  const magic = view.getUint32(0, true);
  if (FAT_MAGIC.has(magic)) throw new Error("refusing fat Mach-O; pass each thin slice separately");
  if (magic !== 0xfeedfacf) throw new Error("unexpected Mach-O 64 magic");
  if (bytes.length < HEADER_SIZE) throw new Error("file is too short for mach_header_64");
  const count = view.getUint32(16, true);
  const end = HEADER_SIZE + view.getUint32(20, true);
  if (end > bytes.length) throw new Error("load commands exceed file size");
  let offset = HEADER_SIZE;
  let uuidOffset: number | undefined;
  for (let i = 0; i < count; i++) {
    if (offset + 8 > end) throw new Error("truncated load command header");
    const cmd = view.getUint32(offset, true);
    const size = view.getUint32(offset + 4, true);
    if (size < 8 || size % 8 !== 0 || offset + size > end) throw new Error("invalid load command size");
    if (cmd === LC_UUID) {
      if (size !== 24) throw new Error(`unexpected LC_UUID size ${size}`);
      if (uuidOffset !== undefined) throw new Error("multiple LC_UUID commands");
      uuidOffset = offset + 8;
    }
    offset += size;
  }
  if (offset !== end) throw new Error("load command table size mismatch");
  if (uuidOffset === undefined) throw new Error("LC_UUID command not found");
  const uuid = createHash("sha256").update(`${product}\0${version}\0${arch}`, "utf8").digest().subarray(0, 16);
  uuid[6] = (uuid[6]! & 0x0f) | 0x50;
  uuid[8] = (uuid[8]! & 0x3f) | 0x80;
  bytes.set(uuid, uuidOffset);
  const hex = uuid.toString("hex").toUpperCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function rewriteMachOUuidFile(file: string, product: string, version: string, arch: string): string {
  const bytes = readFileSync(file);
  const uuid = rewriteMachOUuid(bytes, product, version, arch);
  writeFileSync(file, bytes);
  return uuid;
}
