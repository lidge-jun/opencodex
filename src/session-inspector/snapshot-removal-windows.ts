import { toNamespacedPath } from "node:path";

/** Keep each directory open without sharing delete. Resolve each descendant
 * from its parent handle, including the file marked for deletion. */
export function withWindowsSnapshotRemoval<T>(root: string, run: (remove: (name: string) => void) => T): T {
  if (process.arch !== "x64") throw new Error("Snapshot handles unavailable");
  const { dlopen, ptr } = require("bun:ffi") as typeof import("bun:ffi");
  const kernel = dlopen("kernel32.dll", {
    CreateFileW: { args: ["buffer", "u32", "u32", "ptr", "u32", "u32", "u64"], returns: "u64" },
    GetFileInformationByHandleEx: { args: ["u64", "i32", "buffer", "u32"], returns: "i32" },
    SetFileInformationByHandle: { args: ["u64", "i32", "buffer", "u32"], returns: "i32" },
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
  const pin = (handle: bigint) => {
    if (!handle || handle === 0xffffffffffffffffn) throw unsafe();
    directories.push(handle);
    check(handle, true);
    return handle;
  };
  try {
    // The configured root can itself be an alias. Only its two fixed children
    // and the managed leaf are subject to the no-redirection rule.
    const path = Buffer.from(toNamespacedPath(root) + "\0", "utf16le");
    const home = pin(BigInt(k.CreateFileW(path, 0x100081, 3, null, 3, 0x02000000, 0n)));
    const nt = dlopen("ntdll.dll", {
      NtCreateFile: { args: ["buffer", "u32", "buffer", "buffer", "ptr", "u32", "u32", "u32", "u32", "ptr", "u32"], returns: "i32" },
    });
    try {
      function openChild(parent: bigint, component: string, directory: boolean): bigint {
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
        const status = nt.symbols.NtCreateFile(out, directory ? 0x100081 : 0x110080, attrs,
          Buffer.alloc(16), null, 0, 3, 1, 0x200020 | (directory ? 1 : 0x40), null, 0);
        // Keep the backing buffers live through the call that borrows their pointers.
        name.fill(0);
        unicode.fill(0);
        const handle = out.readBigUInt64LE();
        if (status !== 0 || !handle || handle === 0xffffffffffffffffn) throw unsafe();
        return handle;
      }
      const inspector = pin(openChild(home, "session-inspector", true));
      const sessions = pin(openChild(inspector, "sessions", true));
      return run(name => {
        const file = openChild(sessions, name, false);
        try {
          check(file, false);
          // FileDispositionInfo applies to the opened file, without another path lookup.
          if (!k.SetFileInformationByHandle(file, 4, Buffer.from([1]), 1)) throw unsafe();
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
