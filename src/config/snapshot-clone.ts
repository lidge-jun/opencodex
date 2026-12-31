import { type BigIntStats, closeSync, constants, fchmodSync, fstatSync, ftruncateSync, lstatSync, openSync, opendirSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname } from "node:path";
import { assertAtomicIdentity, assertPrivateTempDescriptor, AtomicWriteSecretResidualError } from "./atomic-write-identity";

// Only a refused verification open can select the ordinary writer. Metadata,
// identity and hook failures must never be retried as another publication.
export class CloneOpenUnavailable extends AtomicWriteSecretResidualError {}

function openCloneForVerification(path: string, retry: boolean): number {
  try { return openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (cause) {
    const code = (cause as NodeJS.ErrnoException)?.code;
    if (code === "EACCES" || code === "EPERM" || (retry && (code === "EMFILE" || code === "ENFILE"))) {
      throw new CloneOpenUnavailable(path, { cause });
    }
    throw cause;
  }
}

export function validateClone(tmp: string, identity: BigIntStats | undefined): void {
  const current = assertAtomicIdentity(tmp, identity);
  if (!identity || current.nlink !== 1n || current.uid !== identity.uid
    || (current.mode & 0o7777n) !== 0o600n || current.size !== identity.size
    || current.mtimeNs !== identity.mtimeNs || current.ctimeNs !== identity.ctimeNs) {
    throw new Error("snapshot clone changed before publication");
  }
}

// Darwin <sys/clonefile.h>. No native binding on other hosts or for small snapshots.
function bindClone() {
  const { dlopen } = require("bun:ffi") as typeof import("bun:ffi");
  return dlopen("/usr/lib/libSystem.B.dylib", {
    fclonefileat: { args: ["i32", "i32", "cstring", "u32"], returns: "i32" },
  });
}
let library: ReturnType<typeof bindClone> | null | undefined;

// A matching name can veto a new clone, never authorize opening or deleting an old one.
// Only on cold staging. Bound directory work and prefer a full write if uncertain.
function clearForCloning(target: string): boolean {
  const directory = opendirSync(dirname(target));
  const prefix = basename(target).normalize("NFC").toLowerCase() + ".ocx.";
  try {
    for (let i = 0; i < 1024; i++) {
      const entry = directory.readSync();
      if (!entry) return true;
      const name = entry.name.normalize("NFC").toLowerCase();
      if (name.startsWith(prefix) && /^\d+\.[0-9a-f-]{36}\.tmp$/.test(name.slice(prefix.length))) return false;
    }
    return false;
  } finally { directory.closeSync(); }
}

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

  private defer(target: string): false {
    this.reset();
    this.retry = { target, after: performance.now() + 60_000 };
    return false;
  }

  private open(temp: string, probe = false): number {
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
      if (probe) {
        // Test read access on an empty file. This inode never holds history.
        fchmodSync(fd, 0o600);
        const check = openSync(temp, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const opened = fstatSync(check, { bigint: true });
          const original = fstatSync(fd, { bigint: true });
          if (opened.dev !== original.dev || opened.ino !== original.ino) throw new Error("snapshot probe changed");
        } finally { closeSync(check); }
      }
      unlinkOwned();
      if (!probe) fchmodSync(fd, 0o600);
      return fd;
    } catch (error) {
      try { unlinkOwned(); } catch { /* already unlinked or identity still unverified */ }
      closeSync(fd);
      throw error;
    }
  }

  verify(tmp: string, payload: string, admitted: (identity: BigIntStats) => void): void {
    // Anchor cleanup to a no-follow descriptor before probing the name. A failed
    // first fstat may be retried on that same descriptor for cleanup only.
    let fd: number | undefined;
    let ownsTemp = false;
    let identity: BigIntStats;
    try {
      let beforeRetry: BigIntStats | undefined;
      try { fd = openCloneForVerification(tmp, false); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== "EMFILE" && code !== "ENFILE") throw error;
        // The private staging descriptor may occupy the last slot. The clone
        // is independent now. Release staging and retry this save just once.
        beforeRetry = lstatSync(tmp, { bigint: true });
        this.reset();
        fd = openCloneForVerification(tmp, true);
      }
      let probeError: Error | undefined;
      try { identity = fstatSync(fd, { bigint: true }); }
      catch (cause) {
        probeError = new Error("snapshot clone descriptor probe failed", { cause });
        identity = fstatSync(fd, { bigint: true });
      }
      if (beforeRetry && (identity.dev !== beforeRetry.dev || identity.ino !== beforeRetry.ino
        || identity.ctimeNs !== beforeRetry.ctimeNs || identity.mtimeNs !== beforeRetry.mtimeNs)) {
        throw new Error("snapshot clone changed during open retry");
      }
      if (!identity.isFile() || identity.nlink !== 1n || identity.uid !== BigInt(process.geteuid!())
        || (identity.mode & 0o7777n) !== 0o600n || identity.size !== BigInt(Buffer.byteLength(payload))) {
        throw new Error("unsafe snapshot clone");
      }
      admitted(identity);
      ownsTemp = true;
      if (probeError) throw probeError;
      assertPrivateTempDescriptor(tmp, fd, true);
    } catch (cause) {
      if (cause instanceof CloneOpenUnavailable) throw cause;
      if (!ownsTemp) throw new AtomicWriteSecretResidualError(tmp, { cause });
      throw cause;
    } finally { if (fd !== undefined) closeSync(fd); }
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
      if (this.fd === undefined) {
        try {
          if (!clearForCloning(target)) return this.defer(target);
          closeSync(this.open(temp, true));
        } catch { return this.defer(target); }
        this.fd = this.open(temp + ".stage");
      }
      const fd = this.fd;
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
      return this.defer(target);
    } catch {
      // Never use a partially patched descriptor as the next base.
      this.reset();
      return false;
    }
  }
}
