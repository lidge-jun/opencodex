import { toNamespacedPath } from "node:path";
import type { FileIdentity } from "../lib/file-identity";

const TRAVERSE = 0x1000a0; // SYNCHRONIZE | FILE_READ_ATTRIBUTES | FILE_TRAVERSE
const LIST = 0x100081; // SYNCHRONIZE | FILE_READ_ATTRIBUTES | FILE_LIST_DIRECTORY
const REMOVE = 0x110080; // SYNCHRONIZE | DELETE | FILE_READ_ATTRIBUTES

// FILE_ID_EXTD_DIR_INFO records contain a 128-bit ID and a counted UTF-16 name.
function collectPage(page: Buffer, entries: Map<string, string>): void {
  const invalid = () => new Error("Invalid snapshot directory listing");
  for (let pos = 0; ; ) {
    if (pos + 88 > page.length) throw invalid();
    const next = page.readUInt32LE(pos);
    const end = next === 0 ? page.length : pos + next;
    const length = page.readUInt32LE(pos + 60);
    if (end > page.length || next % 8 || !length || length % 2 || pos + 88 + length > end) throw invalid();
    if (!(page.readUInt32LE(pos + 56) & 0x410)) { // exclude directories and reparse points
      const name = page.toString("utf16le", pos + 88, pos + 88 + length);
      if (entries.has(name)) throw invalid();
      entries.set(name, page.toString("hex", pos + 72, pos + 88));
    }
    if (!next) break;
    pos = end;
  }
}

/** Keep each directory open without sharing delete. Resolve each descendant
 * from its parent handle, including the file marked for deletion. */
export function withWindowsSnapshotRemoval<T>(
  root: string, inspectorId: FileIdentity, sessionsId: FileIdentity,
  run: (names: Iterable<string>, remove: (name: string) => void) => T,
): T {
  if (process.arch !== "x64") throw new Error("Snapshot handles unavailable");
  const { dlopen, ptr } = require("bun:ffi") as typeof import("bun:ffi");
  const kernel = dlopen("kernel32.dll", {
    CreateFileW: { args: ["buffer", "u32", "u32", "ptr", "u32", "u32", "u64"], returns: "u64" },
    GetFileInformationByHandleEx: { args: ["u64", "i32", "buffer", "u32"], returns: "i32" },
    SetFileInformationByHandle: { args: ["u64", "i32", "buffer", "u32"], returns: "i32" },
    GetLastError: { args: [], returns: "u32" },
    CloseHandle: { args: ["u64"], returns: "i32" },
  });
  const k = kernel.symbols;
  const unsafe = () => new Error("Invalid session storage entry");
  const directories: bigint[] = [];
  const check = (handle: bigint, directory: boolean) => {
    const tag = Buffer.alloc(8);
    // FileAttributeTagInfo. Never follow or remove a reparse point.
    if (!k.GetFileInformationByHandleEx(handle, 9, tag, tag.length)) throw unsafe();
    const attrs = tag.readUInt32LE();
    if ((attrs & 0x400) || Boolean(attrs & 0x10) !== directory) throw unsafe();
  };
  const identity = (handle: bigint) => {
    const id = Buffer.alloc(24); // FileIdInfo
    if (!k.GetFileInformationByHandleEx(handle, 18, id, id.length)) throw unsafe();
    return id;
  };
  const pin = (handle: bigint, expected?: FileIdentity) => {
    if (!handle || handle === 0xffffffffffffffffn) throw unsafe();
    directories.push(handle);
    check(handle, true);
    if (expected) {
      // Bun's Windows bigint stat carries the DWORD volume serial and 64-bit file index.
      const id = identity(handle);
      if (BigInt(id.readUInt32LE()) !== expected.dev || id.readBigUInt64LE(8) !== expected.ino
        || id.readBigUInt64LE(16) !== 0n) throw unsafe();
    }
    return handle;
  };
  try {
    // The configured root can itself be an alias. Only its two fixed children
    // and the managed leaf are subject to the no-redirection rule.
    const path = Buffer.from(toNamespacedPath(root) + "\0", "utf16le");
    const home = pin(BigInt(k.CreateFileW(path, TRAVERSE, 3, null, 3, 0x02000000, 0n)));
    const nt = dlopen("ntdll.dll", {
      NtCreateFile: { args: ["buffer", "u32", "buffer", "buffer", "ptr", "u32", "u32", "u32", "u32", "ptr", "u32"], returns: "i32" },
    });
    try {
      function openChild(parent: bigint, component: string, access: number): bigint {
        const directory = access !== REMOVE;
        if (!/^[A-Za-z0-9_-]+(?:\.json(?:\.gz)?)?$/.test(component)) throw unsafe();
        // 64-bit UNICODE_STRING and OBJECT_ATTRIBUTES with RootDirectory.
        const name = Buffer.from(component + "\0", "utf16le");
        const unicode = Buffer.alloc(16);
        unicode.writeUInt16LE(name.length - 2, 0);
        unicode.writeUInt16LE(name.length, 2);
        unicode.writeBigUInt64LE(BigInt(ptr(name)), 8);
        const attrs = Buffer.alloc(48);
        attrs.writeUInt32LE(attrs.length);
        attrs.writeBigUInt64LE(parent, 8);
        attrs.writeBigUInt64LE(BigInt(ptr(unicode)), 16);
        const out = Buffer.alloc(8);
        // FILE_OPEN, FILE_OPEN_REPARSE_POINT, FILE_SYNCHRONOUS_IO_NONALERT
        // and the directory or non-directory constraint. Only leaves need DELETE.
        const status = nt.symbols.NtCreateFile(out, access, attrs,
          Buffer.alloc(16), null, 0, 3, 1, 0x200020 | (directory ? 1 : 0x40), null, 0);
        // Keep the backing buffers live through the call that borrows their pointers.
        name.fill(0);
        unicode.fill(0);
        const handle = out.readBigUInt64LE();
        if (status !== 0 || !handle || handle === 0xffffffffffffffffn) throw unsafe();
        return handle;
      }
      const inspector = pin(openChild(home, "session-inspector", TRAVERSE), inspectorId);
      const sessions = pin(openChild(inspector, "sessions", LIST), sessionsId);
      const entries = new Map<string, string>();
      const page = Buffer.alloc(64 * 1024);
      // FileIdExtdDirectoryRestartInfo once, then continue on this exact handle.
      for (let kind = 20; ; kind = 19) {
        page.fill(0);
        if (!k.GetFileInformationByHandleEx(sessions, kind, page, page.length)) {
          if (k.GetLastError() === 18) break; // ERROR_NO_MORE_FILES
          throw unsafe();
        }
        collectPage(page, entries);
      }
      return run(entries.keys(), name => {
        const file = openChild(sessions, name, REMOVE);
        try {
          check(file, false);
          if (identity(file).toString("hex", 8) !== entries.get(name)) throw unsafe();
          // FileDispositionInfoEx with DELETE | POSIX_SEMANTICS removes this link
          // when we close, even when a delete-sharing reader keeps the data open.
          if (!k.SetFileInformationByHandle(file, 21, Buffer.from([3, 0, 0, 0]), 4)) throw unsafe();
        } finally {
          if (!k.CloseHandle(file)) throw unsafe();
        }
      });
    } finally {
      nt.close();
    }
  } finally {
    let failed = false;
    try {
      for (const dir of directories.reverse()) {
        try { if (!k.CloseHandle(dir)) failed = true; } catch { failed = true; }
      }
    } finally {
      kernel.close();
    }
    if (failed) throw unsafe();
  }
}
