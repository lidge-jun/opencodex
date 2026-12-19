import { closeSync } from "node:fs";

/** Darwin's inode64 dirent layout is shared by arm64 and x86_64. Consume a
 * duplicate once, leaving the original descriptor live for unlinkat. */
export function darwinSnapshotNames(fd: number): string[] {
  const { dlopen, ptr } = require("bun:ffi") as typeof import("bun:ffi");
  const suffix = process.arch === "x64" ? "$INODE64" : "";
  const openDir = ("fdopendir" + suffix) as "fdopendir";
  const readDir = ("readdir_r" + suffix) as "readdir_r";
  const system = dlopen("/usr/lib/libSystem.B.dylib", {
    dup: { args: ["i32"], returns: "i32" },
    [openDir]: { args: ["i32"], returns: "ptr" },
    [readDir]: { args: ["ptr", "buffer", "buffer"], returns: "i32" },
    closedir: { args: ["ptr"], returns: "i32" },
  });
  const error = () => new Error("Snapshot enumeration failed");
  try {
    const api = system.symbols;
    const copy = api.dup(fd);
    if (copy < 0) throw error();
    const dir = api[openDir](copy);
    if (!dir) {
      closeSync(copy);
      throw error();
    }
    try {
      const names: string[] = [];
      const entry = Buffer.alloc(2048); // Darwin dirent64 includes a 1024-byte d_name.
      const result = Buffer.alloc(8);
      for (;;) {
        if (api[readDir](dir, entry, result) !== 0) throw error();
        if (result.readBigUInt64LE() === 0n) return names;
        if (result.readBigUInt64LE() !== BigInt(ptr(entry))) throw error();
        const length = entry.readUInt16LE(18);
        if (!length || length > 1023 || 22 + length > entry.readUInt16LE(16) || entry[21 + length] !== 0) throw error();
        const type = entry[20];
        if (type === 0) throw error(); // DT_UNKNOWN cannot establish a regular file.
        if (type === 8) names.push(entry.toString("utf8", 21, 21 + length));
      }
    } finally {
      if (api.closedir(dir) !== 0) throw error();
    }
  } finally {
    system.close();
  }
}
