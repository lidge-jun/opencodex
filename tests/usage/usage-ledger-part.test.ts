/** The compressed form of a range of usage.jsonl: exact, self-describing, and closed to damage. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, closeSync, existsSync, mkdtempSync, openSync, readFileSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { flushDirectoryToDisk, flushFileToDisk, flushPathToDisk, renameDurably } from "../../src/lib/durable-sync";
import { LEDGER_PART_FRAME_BYTES, LedgerPartError, openLedgerPart, verifyLedgerPart, writeLedgerPart, type LedgerPartRange, type LedgerRead } from "../../src/usage/ledger-part";
import { removeTreeWithRetry } from "../helpers/remove-tree";

let dir = "";
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ocx-ledger-part-")); });
afterEach(() => { removeTreeWithRetry(dir); });

const START = 5_000_000_000;
const reader = (bytes: Buffer, start = START): LedgerRead => (target, offset, length, position) =>
  bytes.copy(target, offset, position - start, Math.min(bytes.length, position - start + length));
const rangeOf = (bytes: Buffer): LedgerPartRange => ({ ledgerId: "ledger-1", start: START, end: START + bytes.length, nextStart: START + bytes.length + 1024 });

/** Rows of very different lengths, a CRLF row, a row longer than two frames, and a torn last row. */
function ledger(): Buffer {
  const rows = Array.from({ length: 3_000 }, (_, index) => JSON.stringify({ requestId: `r${index}`, model: "한글", pad: "x".repeat((index * 37) % 900) }) + (index % 7 === 0 ? "\r\n" : "\n"));
  rows.splice(1_500, 0, JSON.stringify({ requestId: "long", pad: "y".repeat(LEDGER_PART_FRAME_BYTES * 2 + 11) }) + "\n");
  return Buffer.from(rows.join("") + '{"requestId":"torn');
}

async function written(bytes = ledger()) {
  const path = join(dir, "part.jsonl.zst");
  const result = await writeLedgerPart(path, rangeOf(bytes), reader(bytes));
  return { path, bytes, result };
}

test("a part gives back every byte at its ledger offset", async () => {
  const { path, bytes, result } = await written();
  await verifyLedgerPart(path, rangeOf(bytes), reader(bytes));
  expect(result).toEqual({ originalBytes: bytes.length, storedBytes: statSync(path).size });
  expect(result.storedBytes).toBeLessThan(bytes.length / 4);
  const part = openLedgerPart(path);
  try {
    expect({ ledgerId: part.ledgerId, start: part.start, end: part.end, nextStart: part.nextStart }).toEqual(rangeOf(bytes));
    const all = Buffer.alloc(bytes.length);
    for (let at = 0; at < all.length;) { const count = part.read(all, at, 100_003, START + at); expect(count).toBeGreaterThan(0); at += count; }
    expect(all.equals(bytes)).toBe(true);
    const row = Buffer.alloc(12);
    const offset = bytes.indexOf('"requestId":"r2999"');
    expect(part.read(row, 0, 12, START + offset)).toBe(12);
    expect(row.toString()).toBe('"requestId":');
    expect([part.read(row, 0, 12, START - 1), part.read(row, 0, 12, part.end), part.read(row, 0, 12, part.nextStart)]).toEqual([0, 0, 0]);
  } finally { part.close(); }
});

test("a plain zstd reader sees only the original lines", async () => {
  const { path, bytes } = await written();
  expect(zstdDecompressSync(readFileSync(path)).equals(bytes)).toBe(true);
});

test.skipIf(process.platform === "win32")("a part is private to its owner and never replaces a file", async () => {
  const { path, bytes } = await written();
  expect(statSync(path).mode & 0o777).toBe(0o600);
  await expect(writeLedgerPart(path, rangeOf(bytes), reader(bytes))).rejects.toThrow("EEXIST");
  await verifyLedgerPart(path, rangeOf(bytes), reader(bytes));
});

test("damage anywhere is reported and never returned as rows", async () => {
  const { path, bytes } = await written();
  const good = readFileSync(path);
  const broken = join(dir, "broken.zst");
  // One flipped bit at positions spread over frames, description and footer.
  for (let step = 0; step < 60; step += 1) {
    const copy = Buffer.from(good);
    copy[Math.floor((good.length - 1) * (step / 59))]! ^= 1 << (step % 8);
    writeFileSync(broken, copy);
    await expect(verifyLedgerPart(broken, rangeOf(bytes), reader(bytes))).rejects.toBeInstanceOf(LedgerPartError);
  }
  for (const length of [0, 10, 24, Math.floor(good.length / 2), good.length - 1]) {
    writeFileSync(broken, good);
    truncateSync(broken, length);
    expect(() => openLedgerPart(broken)).toThrow(LedgerPartError);
  }
  writeFileSync(broken, Buffer.concat([good, Buffer.from("\n")]));
  expect(() => openLedgerPart(broken)).toThrow(LedgerPartError);
  // The header in front of the description: its magic number and its length.
  const header = good.length - 24 - good.readUInt32LE(good.length - 16) - 8;
  for (const at of [header, header + 4]) {
    const copy = Buffer.from(good);
    copy[at]! ^= 1;
    writeFileSync(broken, copy);
    expect(() => openLedgerPart(broken)).toThrow(LedgerPartError);
  }
});

test("a part is refused when the original or the expected range differs", async () => {
  const { path, bytes } = await written();
  const changed = Buffer.from(bytes);
  changed[bytes.length - 3]! ^= 1;
  await expect(verifyLedgerPart(path, rangeOf(bytes), reader(changed))).rejects.toThrow("differs from the original");
  await expect(verifyLedgerPart(path, rangeOf(bytes), reader(bytes.subarray(0, -1)))).rejects.toThrow("differs from the original");
  for (const wrong of [{ ledgerId: "other" }, { start: START + 1 }, { nextStart: START + bytes.length }]) {
    await expect(verifyLedgerPart(path, { ...rangeOf(bytes), ...wrong }, reader(bytes))).rejects.toThrow("another range");
  }
});

test("a source that ends early leaves no part that opens", async () => {
  const bytes = ledger();
  const path = join(dir, "short.zst");
  await expect(writeLedgerPart(path, rangeOf(bytes), reader(bytes.subarray(0, 300_000)))).rejects.toThrow("ended while it was compressed");
  expect(() => openLedgerPart(path)).toThrow(LedgerPartError);
});

test("files, folders and renames can be flushed to the disk, and a failed flush throws", () => {
  const from = join(dir, "from");
  const to = join(dir, "to with space");
  writeFileSync(from, "x");
  const fd = openSync(from, "r+");
  flushFileToDisk(fd);
  closeSync(fd);
  expect(() => flushFileToDisk(fd)).toThrow();
  // The product flushes a file it did not write through this, and Windows needs a writable handle for it.
  const written = join(dir, "written");
  writeFileSync(written, "row\n", { mode: 0o600 });
  flushPathToDisk(written);
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    chmodSync(written, 0o400);
    expect(() => flushPathToDisk(written)).toThrow("EACCES");
  }
  flushDirectoryToDisk(dir);
  renameDurably(from, to);
  expect([existsSync(from), readFileSync(to, "utf8")]).toEqual([false, "x"]);
  expect(() => renameDurably(from, to)).toThrow();
});
