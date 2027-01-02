import { randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { sameFileIdentity } from "../../../lib/file-identity";
import {
  isWindowsReparsePoint,
  nativeReparseProbeApplies,
} from "../../../lib/private-sqlite-path";
import { assertNotRealHomeUnderTest } from "../../../lib/test-home-guard";
import {
  forgetEphemeralSecretPath,
  hardenSecretDir,
  hardenSecretPath,
} from "../../../lib/windows-secret-acl";

export const CODEX_AFFINITY_KEY_FILENAME = "codex-affinity.key";
export const QUOTA_TAG_SALT_FILENAME = "quota-tag.salt";
const LINK_RACE_RETRIES = 4;
const LINK_RACE_SLEEP_MS = 10;

export class ExternalSecretFileError extends Error {
  readonly code = "OCX_EXTERNAL_SECRET_FILE";
  constructor(message: string) {
    super(message);
    this.name = "ExternalSecretFileError";
  }
}

export function codexAffinityKeyPath(homeDir: string): string {
  return join(homeDir, CODEX_AFFINITY_KEY_FILENAME);
}

export function quotaTagSaltPath(homeDir: string): string {
  return join(homeDir, QUOTA_TAG_SALT_FILENAME);
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

function readExactFromFd(fd: number, maxBytes: number): Buffer {
  const chunks: Buffer[] = [];
  let total = 0;
  while (total <= maxBytes) {
    const chunk = Buffer.allocUnsafe(Math.min(4096, maxBytes + 1 - total));
    const n = readSync(fd, chunk, 0, chunk.length, null);
    if (n === 0) return Buffer.concat(chunks, total);
    chunks.push(chunk.subarray(0, n));
    total += n;
  }
  throw new ExternalSecretFileError("external secret file exceeds maximum allowed size");
}

function inspectWindowsSecretBeforeOpen(
  path: string,
): { readonly dev: bigint; readonly ino: bigint } | "retry-link" | null {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path, { bigint: true });
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw new ExternalSecretFileError(`cannot inspect external secret file: ${errorCode(error) ?? "IO"}`);
  }
  let reparse = false;
  if (nativeReparseProbeApplies(process.platform, process.arch)) {
    try {
      reparse = isWindowsReparsePoint(path);
    } catch {
      throw new ExternalSecretFileError("external secret file reparse probe failed");
    }
  }
  if (reparse || !stat.isFile() || stat.isSymbolicLink()) {
    throw new ExternalSecretFileError("refusing symbolic link or reparse point at external secret file");
  }
  if (stat.nlink === 2n) return "retry-link";
  if (stat.nlink !== 1n) {
    throw new ExternalSecretFileError("external secret file must have exactly one hard link");
  }
  return { dev: stat.dev as bigint, ino: stat.ino as bigint };
}

function readVerifiedSecretOnce(path: string, minBytes: number, maxBytes: number): Buffer | "retry-link" | null {
  let beforeWin: { readonly dev: bigint; readonly ino: bigint } | undefined;
  if (process.platform === "win32") {
    const inspected = inspectWindowsSecretBeforeOpen(path);
    if (inspected === null || inspected === "retry-link") return inspected;
    beforeWin = inspected;
  }
  const flags =
    constants.O_RDONLY
    | (process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  let fd: number;
  try {
    fd = openSync(path, flags);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return null;
    if (code === "ELOOP") {
      throw new ExternalSecretFileError("refusing symbolic link at external secret file");
    }
    throw new ExternalSecretFileError(`cannot open external secret file: ${code ?? "IO"}`);
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) {
      throw new ExternalSecretFileError("external secret path is not a regular file");
    }
    if (stat.nlink === 2n) return "retry-link";
    if (stat.nlink !== 1n) {
      throw new ExternalSecretFileError("external secret file must have exactly one hard link");
    }
    if (process.platform !== "win32") {
      if (stat.uid !== BigInt(process.getuid!())) {
        throw new ExternalSecretFileError("external secret file is not owned by the current user");
      }
      if ((stat.mode & 0o077n) !== 0n) {
        throw new ExternalSecretFileError("external secret file permissions must be 0600");
      }
    } else if (beforeWin && !sameFileIdentity(beforeWin, stat)) {
      throw new ExternalSecretFileError("external secret file changed identity during open");
    }
    if (stat.size < BigInt(minBytes) || stat.size > BigInt(maxBytes)) {
      throw new ExternalSecretFileError("external secret file has invalid byte length");
    }
    const data = readExactFromFd(fd, maxBytes);
    if (data.length < minBytes || data.length > maxBytes) {
      throw new ExternalSecretFileError("external secret file length changed during read");
    }
    return data;
  } finally {
    closeSync(fd);
  }
}

export function readExternalSecretBytes(
  path: string,
  minBytes: number,
  maxBytes: number,
): Buffer | null {
  for (let attempt = 0; attempt <= LINK_RACE_RETRIES; attempt += 1) {
    const result = readVerifiedSecretOnce(path, minBytes, maxBytes);
    if (result !== "retry-link") return result;
    if (attempt < LINK_RACE_RETRIES) Bun.sleepSync(LINK_RACE_SLEEP_MS);
  }
  throw new ExternalSecretFileError("external secret file retained unexpected extra hard links");
}

function publishExternalSecretAtomic(path: string, payload: Buffer): boolean {
  const dir = dirname(path);
  assertNotRealHomeUnderTest(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    hardenSecretDir(dir, { required: true });
  } else {
    chmodSync(dir, 0o700);
  }
  const temp = join(dir, `.${randomUUID()}.secret.tmp`);
  const createFlags =
    constants.O_WRONLY
    | constants.O_CREAT
    | constants.O_EXCL
    | (process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0));
  let fd: number | undefined;
  let linkAttempted = false;
  try {
    fd = openSync(temp, createFlags, 0o600);
    if (process.platform === "win32") {
      hardenSecretPath(temp, { required: true });
    }
    let offset = 0;
    while (offset < payload.length) {
      offset += writeSync(fd, payload, offset, payload.length - offset);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    if (process.platform !== "win32") chmodSync(temp, 0o600);
    linkAttempted = true;
    linkSync(temp, path);
    return true;
  } catch (error) {
    if (errorCode(error) === "EEXIST" && linkAttempted) return false;
    throw error;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* best-effort close */
      }
    }
    // SECURITY: Never truncate `temp` after `linkSync` — both paths share one inode.
    try {
      unlinkSync(temp);
    } catch {
      /* best-effort cleanup */
    }
    forgetEphemeralSecretPath(temp);
  }
}

export function loadOrCreateExternalSecretBytes(
  homeDir: string,
  filename: string,
  byteLen: number,
  seedBytes?: Uint8Array,
): Buffer {
  const path = join(homeDir, filename);
  const existing = readExternalSecretBytes(path, byteLen, byteLen);
  if (existing !== null) return existing;
  const candidate = seedBytes !== undefined ? Buffer.from(seedBytes) : randomBytes(byteLen);
  if (candidate.length !== byteLen) {
    throw new ExternalSecretFileError(`secret seed must be exactly ${byteLen} bytes`);
  }
  publishExternalSecretAtomic(path, candidate);
  const verified = readExternalSecretBytes(path, byteLen, byteLen);
  if (verified === null) {
    throw new ExternalSecretFileError("external secret file disappeared immediately after creation");
  }
  return verified;
}

export function readExternalSecretString(
  path: string,
  minChars: number,
  maxChars: number,
): string | null {
  const raw = readExternalSecretBytes(path, minChars, maxChars + 2);
  if (raw === null) return null;
  const trimmed = raw.toString("utf8").trim();
  if (trimmed.length < minChars || trimmed.length > maxChars || /\s/.test(trimmed)) {
    throw new ExternalSecretFileError("external secret text is malformed");
  }
  return trimmed;
}

export function loadOrCreateExternalSecretString(
  homeDir: string,
  filename: string,
  minChars: number,
  maxChars: number,
  seedValue?: string,
): string {
  const path = join(homeDir, filename);
  const existing = readExternalSecretString(path, minChars, maxChars);
  if (existing !== null) return existing;
  const value = seedValue !== undefined ? seedValue.trim() : randomBytes(32).toString("hex");
  if (value.length < minChars || value.length > maxChars || /\s/.test(value)) {
    throw new ExternalSecretFileError("external secret seed text is invalid");
  }
  publishExternalSecretAtomic(path, Buffer.from(`${value}\n`, "utf8"));
  const verified = readExternalSecretString(path, minChars, maxChars);
  if (verified === null) {
    throw new ExternalSecretFileError("external secret file disappeared immediately after creation");
  }
  return verified;
}
