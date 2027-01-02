import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";

let privateWriteSeq = 0;

export class OcxStorePathError extends Error {
  readonly code = "OCX_STORE_PATH_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "OcxStorePathError";
  }
}

export function ocxDbConflictsDirForHome(homeDir: string): string {
  return join(homeDir, "backups", "conflicts");
}

export function sha256Bytes(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function validateStoreRelPath(homeDir: string, relPath: string): {
  readonly normalizedRelPath: string;
  readonly absolutePath: string;
} {
  if (!relPath || relPath.includes("\0") || isAbsolute(relPath)) {
    throw new OcxStorePathError(`store relative path must be relative to home: ${relPath}`);
  }
  const normalized = normalize(relPath).replaceAll("\\", "/");
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    throw new OcxStorePathError(`store relative path escapes home: ${relPath}`);
  }
  const resolvedHome = resolve(homeDir);
  const absolutePath = resolve(resolvedHome, normalized);
  const relBack = relative(resolvedHome, absolutePath).replaceAll("\\", "/");
  if (!relBack || relBack === ".." || relBack.startsWith("../") || isAbsolute(relBack)) {
    throw new OcxStorePathError(`store path escapes home: ${relPath}`);
  }
  return { normalizedRelPath: normalized, absolutePath };
}

function assertNoSymlinkPath(path: string): void {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info?.isSymbolicLink()) {
    throw new OcxStorePathError(`refusing symbolic link at path: ${path}`);
  }
}

export function assertNoSymlinksUnderRoot(rootDir: string, targetPath: string): void {
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(targetPath);
  const rel = relative(resolvedRoot, resolvedTarget).replaceAll("\\", "/");
  if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) {
    throw new OcxStorePathError(`path escapes root directory: ${targetPath}`);
  }
  assertNoSymlinkPath(resolvedRoot);
  if (!rel || rel === ".") return;
  let current = resolvedRoot;
  for (const segment of rel.split("/")) {
    if (!segment || segment === ".") continue;
    current = join(current, segment);
    assertNoSymlinkPath(current);
  }
}

function syncDirectoryPath(dirPath: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(dirPath, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function ensurePrivateDir(dirPath: string, rootDir?: string): void {
  if (rootDir !== undefined) {
    assertNoSymlinksUnderRoot(rootDir, dirPath);
  } else {
    assertNoSymlinkPath(dirPath);
  }
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const info = lstatSync(dirPath);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new OcxStorePathError(`refusing non-directory or symlink at ${dirPath}`);
  }
  if (process.platform !== "win32") chmodSync(dirPath, 0o700);
}

export function writePrivateAtomicBytes(
  targetPath: string,
  bytes: Uint8Array | string,
  options: { readonly rootDir?: string; readonly afterRenameHook?: (path: string) => void } = {},
): { readonly sha256: string; readonly byteLen: number; readonly mtimeMs: number } {
  const parent = dirname(targetPath);
  if (options.rootDir !== undefined) {
    assertNoSymlinksUnderRoot(options.rootDir, targetPath);
  }
  ensurePrivateDir(parent, options.rootDir);
  assertNoSymlinkPath(targetPath);

  const data = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : Buffer.from(bytes);
  privateWriteSeq += 1;
  const tempPath = join(parent, `.ocx-store.${process.pid}.${privateWriteSeq}.tmp`);
  assertNoSymlinkPath(tempPath);

  try {
    const fd = openSync(tempPath, "wx", 0o600);
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (process.platform !== "win32") chmodSync(tempPath, 0o600);
    renameSync(tempPath, targetPath);
    syncDirectoryPath(parent);
    options.afterRenameHook?.(targetPath);
    const stat = statSync(targetPath);
    return {
      sha256: sha256Bytes(data),
      byteLen: data.byteLength,
      mtimeMs: Math.trunc(stat.mtimeMs),
    };
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Best-effort temp cleanup.
    }
    throw error;
  }
}

export function readFileSnapshotIfPresent(
  filePath: string,
  rootDir?: string,
): {
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly byteLen: number;
  readonly mtimeMs: number;
} | null {
  if (rootDir !== undefined) {
    assertNoSymlinksUnderRoot(rootDir, filePath);
  } else {
    assertNoSymlinkPath(filePath);
  }
  const info = statSync(filePath, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile()) {
    throw new OcxStorePathError(`expected regular file at ${filePath}`);
  }
  const bytes = readFileSync(filePath);
  return {
    bytes,
    sha256: sha256Bytes(bytes),
    byteLen: bytes.byteLength,
    mtimeMs: Math.trunc(info.mtimeMs),
  };
}
