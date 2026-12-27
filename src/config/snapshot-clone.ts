import { closeSync, fchmodSync, fstatSync, ftruncateSync, lstatSync, openSync, unlinkSync, writeSync } from "node:fs";

// Darwin <sys/clonefile.h>. No native binding on other hosts or for small snapshots.
function bindClone() {
  const { dlopen } = require("bun:ffi") as typeof import("bun:ffi");
  return dlopen("/usr/lib/libSystem.B.dylib", {
    fclonefileat: { args: ["i32", "i32", "cstring", "u32"], returns: "i32" },
  });
}
let library: ReturnType<typeof bindClone> | null | undefined;

/** One unnamed, private staging inode. Never trust or patch the published file. */
export class SnapshotClone {
  private fd?: number;
  private bytes?: Buffer;
  private target?: string;
  private retry?: { target: string; after: number };

  reset(): void {
    const fd = this.fd;
    this.fd = undefined;
    this.bytes = undefined;
    this.target = undefined;
    this.retry = undefined;
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* never retry a possibly released descriptor */ }
    }
  }

  private open(temp: string): number {
    const fd = openSync(temp, "wx+", 0o000);
    const unlinkOwned = () => {
      const file = fstatSync(fd, { bigint: true });
      const linked = lstatSync(temp, { bigint: true });
      if (!file.isFile() || file.dev === 0n || file.ino === 0n || file.dev !== linked.dev || file.ino !== linked.ino) {
        throw new Error("snapshot staging identity changed");
      }
      unlinkSync(temp);
    };
    try {
      // A failed probe may leave an empty name. Retry cleanup only with fresh identity evidence.
      unlinkOwned();
      fchmodSync(fd, 0o600);
      return fd;
    } catch (error) {
      try { unlinkOwned(); } catch { /* already unlinked or identity still unverified */ }
      closeSync(fd);
      throw error;
    }
  }

  stage(target: string, temp: string, content: string): boolean {
    if (this.retry?.target === target && performance.now() < this.retry.after) return false;
    if (this.target !== target) this.reset();
    if (process.platform !== "darwin" || temp.includes("\0")) return false;
    if (library === undefined) {
      try { library = bindClone(); } catch { library = null; }
    }
    if (!library) return false;
    try {
      this.target = target;
      // Never let an occupied staging name block the ordinary exclusive full write.
      const fd = this.fd ??= this.open(temp + ".stage");
      const stat = fstatSync(fd);
      if (stat.nlink !== 0 || (stat.mode & 0o7777) !== 0o600 || !stat.isFile()
        || stat.uid !== process.geteuid!() || stat.size !== (this.bytes?.length ?? 0)) {
        throw new Error("unsafe snapshot staging file");
      }
      const next = Buffer.from(content);
      const old = this.bytes;
      const block = 16 * 1024;
      for (let offset = 0; offset < next.length; offset += block) {
        const part = next.subarray(offset, offset + block);
        if (old && old.subarray(offset, offset + block).equals(part)) continue;
        for (let done = 0; done < part.length;) {
          const n = writeSync(fd, part, done, part.length - done, offset + done);
          if (!n) throw new Error("short snapshot write");
          done += n;
        }
      }
      if (old && old.length > next.length) ftruncateSync(fd, next.length);
      // AT_FDCWD, CLONE_NOOWNERCOPY. No ACL copy or replacement of an occupied name.
      if (library.symbols.fclonefileat(fd, -2, Buffer.from(temp + "\0"), 2) === 0) {
        this.bytes = next;
        return true;
      }
      // A transient resource failure and an unsupported volume both need a full write
      // now. Bound repeated staging work without disabling cloning for the entire run.
      this.reset();
      this.retry = { target, after: performance.now() + 60_000 };
      return false;
    } catch {
      // Never use a partially patched descriptor as the next base.
      this.reset();
      return false;
    }
  }
}
