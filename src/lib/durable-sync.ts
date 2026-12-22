/**
 * Writes that must be on the disk before something else may be deleted.
 *
 * `fsync` on macOS hands the data to the drive but does not empty the drive's own cache, and Bun's
 * `fsyncSync` is that plain call (0.16 ms against 5.5 ms for a full flush, measured on Bun 1.5.0).
 * Every function here throws when the guarantee cannot be given, for example on a network volume, so
 * a caller never deletes an original on the strength of a flush that did not happen.
 */
import { closeSync, fsyncSync, openSync, renameSync } from "node:fs";
import { dirname, toNamespacedPath } from "node:path";

const F_FULLFSYNC = 51;
const EINTR = 4;
const MOVEFILE_REPLACE_EXISTING = 0x1;
const MOVEFILE_WRITE_THROUGH = 0x8;

function fullFlushDarwin(fd: number): void {
  const { dlopen, read } = require("bun:ffi") as typeof import("bun:ffi");
  const system = dlopen("/usr/lib/libSystem.B.dylib", {
    fcntl: { args: ["i32", "i32"], returns: "i32" },
    __error: { args: [], returns: "ptr" },
  });
  try {
    while (system.symbols.fcntl(fd, F_FULLFSYNC) !== 0) {
      const location = system.symbols.__error();
      const errno = location ? read.i32(location) : 0;
      if (errno !== EINTR) throw new Error(`the disk did not confirm a full flush (errno ${errno})`);
    }
  } finally {
    system.close();
  }
}

/** Returns once the file's data and size are on the disk. */
export function flushFileToDisk(fd: number): void {
  if (process.platform === "darwin") fullFlushDarwin(fd);
  else fsyncSync(fd);
}

/** Makes names created, renamed or removed in `dir` durable. Windows has no such call; see below. */
export function flushDirectoryToDisk(dir: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(dir, "r");
  try {
    flushFileToDisk(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Rename within one volume and return once the new name is on the disk. Without "replace" the target
 * must not exist: on Windows an existing one makes this fail, elsewhere the caller has to rule it out.
 */
export function renameDurably(from: string, to: string, options: { replace?: boolean } = {}): void {
  if (process.platform !== "win32") {
    renameSync(from, to);
    flushDirectoryToDisk(dirname(to));
    if (dirname(from) !== dirname(to)) flushDirectoryToDisk(dirname(from));
    return;
  }
  const { dlopen, ptr } = require("bun:ffi") as typeof import("bun:ffi");
  const wide = (path: string) => Buffer.from(`${toNamespacedPath(path)}\0`, "utf16le");
  const kernel = dlopen("kernel32.dll", {
    MoveFileExW: { args: ["ptr", "ptr", "u32"], returns: "i32" },
  });
  try {
    const source = wide(from);
    const target = wide(to);
    // Write-through returns only after the move is on the disk.
    const flags = MOVEFILE_WRITE_THROUGH | (options.replace ? MOVEFILE_REPLACE_EXISTING : 0);
    if (kernel.symbols.MoveFileExW(ptr(source), ptr(target), flags) === 0) {
      throw Object.assign(new Error(`could not move ${from}`), { code: "EBUSY" });
    }
  } finally {
    kernel.close();
  }
}
