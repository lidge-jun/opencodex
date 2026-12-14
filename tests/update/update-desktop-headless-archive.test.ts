import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArchiveRefusal, directorySink, extractAppArchive, TarExtractor, type ArchiveSink } from "../../src/desktop-update/archive";

interface Entry { name: string; type?: string; data?: string | Uint8Array; mode?: number; magic?: "gnu" | "posix"; badChecksum?: boolean; prefix?: string }

function header(e: Entry, size: number): Uint8Array {
  const block = new Uint8Array(512);
  const put = (offset: number, value: string) => block.set(new TextEncoder().encode(value), offset);
  put(0, e.name);
  put(100, `${(e.mode ?? 0o644).toString(8).padStart(7, "0")}\0`);
  put(108, "0000000\0"); put(116, "0000000\0");
  put(124, `${size.toString(8).padStart(11, "0")}\0`);
  put(136, "00000000000\0");
  block[156] = (e.type ?? "0").charCodeAt(0);
  if ((e.magic ?? "gnu") === "gnu") put(257, "ustar  \0"); else { put(257, "ustar\0"); put(263, "00"); }
  if (e.prefix) put(345, e.prefix);
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : block[i]!;
  put(148, `${(sum + (e.badChecksum ? 1 : 0)).toString(8).padStart(6, "0")}\0 `);
  return block;
}

function tar(entries: Entry[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const e of entries) {
    const data = typeof e.data === "string" ? new TextEncoder().encode(e.data) : e.data ?? new Uint8Array();
    parts.push(header(e, data.byteLength), data, new Uint8Array((512 - (data.byteLength % 512)) % 512));
  }
  parts.push(new Uint8Array(1024));
  return Buffer.concat(parts);
}

const APP: Entry[] = [
  { name: "OpenCodex.app/", type: "5", mode: 0o755 },
  { name: "OpenCodex.app/Contents", type: "5", mode: 0o755 },
  { name: "OpenCodex.app/Contents/Info.plist", data: "<plist/>" },
  { name: "OpenCodex.app/Contents/MacOS", type: "5", mode: 0o755 },
  { name: "OpenCodex.app/Contents/MacOS/ocx", data: "#!bin", mode: 0o4755 },
];

function memorySink() {
  const made: string[] = [];
  const files = new Map<string, { mode: number; data: string }>();
  const sink: ArchiveSink = {
    mkdir: path => { made.push(path); },
    create: (path, mode) => {
      const entry = { mode, data: "" };
      files.set(path, entry);
      return { write: bytes => { entry.data += new TextDecoder().decode(bytes); }, close: () => {} };
    },
  };
  return { sink, made, files };
}

const refusal = async (entries: Entry[] | Uint8Array) => {
  const m = memorySink();
  try { await extractAppArchive(gzipSync(entries instanceof Uint8Array ? entries : tar(entries)), m.sink); return "accepted"; }
  catch (error) { return error instanceof ArchiveRefusal ? error.message : `other: ${String(error)}`; }
};

describe("macOS app archive extraction", () => {
  test("unpacks the one app tree, reducing modes to 0755/0644", async () => {
    const m = memorySink();
    await extractAppArchive(gzipSync(tar(APP)), m.sink);
    expect(m.made).toEqual(["OpenCodex.app", "OpenCodex.app/Contents", "OpenCodex.app/Contents/MacOS"]);
    expect(m.files.get("OpenCodex.app/Contents/MacOS/ocx")).toEqual({ mode: 0o755, data: "#!bin" });
    expect(m.files.get("OpenCodex.app/Contents/Info.plist")).toEqual({ mode: 0o644, data: "<plist/>" });
  });

  test("accepts data split across arbitrary chunk boundaries, GNU long names and pax paths", () => {
    const long = `OpenCodex.app/Contents/${"a".repeat(150)}`;
    const entries: Entry[] = [...APP.slice(0, 2),
      { name: "././@LongLink", type: "L", data: `${long}\0` }, { name: "trunc", data: "long" },
      { name: "PaxHeader", type: "x", data: "39 path=OpenCodex.app/Contents/pax.txt\n" }, { name: "ignored", data: "pax", magic: "posix" },
      { name: "Info.plist", prefix: "OpenCodex.app/Contents", magic: "posix", data: "x".repeat(700) }];
    const bytes = tar(entries);
    const m = memorySink();
    const extractor = new TarExtractor(m.sink);
    for (let i = 0; i < bytes.byteLength; i += 7) extractor.push(bytes.subarray(i, i + 7));
    extractor.finish();
    expect(m.files.get(long)?.data).toBe("long");
    expect(m.files.get("OpenCodex.app/Contents/pax.txt")?.data).toBe("pax");
    expect(m.files.get("OpenCodex.app/Contents/Info.plist")?.data).toBe("x".repeat(700));
  });

  test("refuses links, devices, traversal, other roots, duplicates and orphans", async () => {
    const cases: Array<[Entry, string]> = [
      [{ name: "OpenCodex.app/Contents/link", type: "2" }, "not a file or directory"],
      [{ name: "OpenCodex.app/Contents/hard", type: "1" }, "not a file or directory"],
      [{ name: "OpenCodex.app/Contents/dev", type: "3" }, "not a file or directory"],
      [{ name: "OpenCodex.app/Contents/fifo", type: "6" }, "not a file or directory"],
      [{ name: "OpenCodex.app/Contents/../../etc/x" }, "unsafe component"],
      [{ name: "OpenCodex.app/./x" }, "unsafe component"],
      [{ name: "OpenCodex.app//x" }, "unsafe component"],
      [{ name: "/OpenCodex.app/x" }, "outside OpenCodex.app/"],
      [{ name: "Other.app/x" }, "outside OpenCodex.app/"],
      [{ name: "OpenCodex.app/Contents/Info.plist" }, "names one path twice"],
      [{ name: "OpenCodex.app/Missing/x" }, "precedes its directory"],
      [{ name: "OpenCodex.app/Contents/bad", badChecksum: true }, "checksum"],
    ];
    for (const [entry, message] of cases) expect(await refusal([...APP, entry])).toContain(message);
    expect(await refusal([{ name: "OpenCodex.app", data: "file" }])).toContain("outside OpenCodex.app/");
    expect(await refusal(APP.slice(1))).toContain("precedes its directory");
  });

  test("refuses truncation, trailing data and a non-gzip payload", async () => {
    const whole = tar(APP);
    expect(await refusal(whole.subarray(0, 512 * 6 + 3))).toContain("truncated");
    expect(await refusal(Buffer.concat([whole, Buffer.from("junk")]))).toContain("after its end");
    const m = memorySink();
    await expect(extractAppArchive(new TextEncoder().encode("not gzip"), m.sink)).rejects.toBeInstanceOf(ArchiveRefusal);
  });

  test("the directory sink creates exclusively inside its destination", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ocx-archive-test-"));
    try {
      await extractAppArchive(gzipSync(tar(APP)), directorySink(dir));
      expect(readFileSync(join(dir, "OpenCodex.app/Contents/MacOS/ocx"), "utf8")).toBe("#!bin");
      if (process.platform !== "win32") expect(statSync(join(dir, "OpenCodex.app/Contents/MacOS/ocx")).mode & 0o7777).toBe(0o755);
      await expect(extractAppArchive(gzipSync(tar(APP)), directorySink(dir))).rejects.toThrow();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
