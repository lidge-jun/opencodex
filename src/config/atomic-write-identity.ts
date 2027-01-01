import { type BigIntStats, fstatSync, lstatSync } from "node:fs";

export class AtomicWriteResidualTempError extends Error {
  constructor(readonly tempPath: string, readonly hardened = true, options?: ErrorOptions) {
    super(`Atomic config write left a ${hardened ? "hardened " : ""}zero-byte temporary file`, options);
    this.name = "AtomicWriteResidualTempError";
  }
}

export class AtomicWriteSecretResidualError extends Error {
  constructor(readonly tempPath: string, options?: ErrorOptions) {
    super("Atomic config write could not scrub or remove a secret-bearing temporary file", options);
    this.name = "AtomicWriteSecretResidualError";
  }
}

// Zero dev/ino is refused only where publication relies on stable identity (exclusive
// recovery copies); ordinary saves must keep working on filesystems that report zero.
export function assertPrivateTempDescriptor(path: string, descriptor: number, requireStableIdentity = false): void {
  const opened = fstatSync(descriptor, { bigint: true });
  const linked = lstatSync(path, { bigint: true });
  if (!opened.isFile() || !linked.isFile()
    || (requireStableIdentity && (opened.dev === 0n || opened.ino === 0n))
    || opened.dev !== linked.dev || opened.ino !== linked.ino) {
    throw new Error("atomic temporary file identity changed before write");
  }
  if (process.platform !== "win32" && (opened.mode & 0o777n) !== 0o600n) {
    throw new Error("atomic temporary file permissions are not owner-only");
  }
}

export function assertAtomicIdentity(entry: string, identity: BigIntStats | undefined): BigIntStats {
  const current = lstatSync(entry, { bigint: true });
  if (!identity?.isFile() || identity.dev === 0n || identity.ino === 0n || !current.isFile()
    || current.dev !== identity.dev || current.ino !== identity.ino) {
    throw new Error("atomic exclusive publication identity changed");
  }
  return current;
}
