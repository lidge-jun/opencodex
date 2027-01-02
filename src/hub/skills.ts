import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants as fsConstants, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { isMissingPathError, nextAtomicTempSequence, syncParentDirectory } from "../config/atomic-write";
import { getConfigDir } from "../config/paths";
import { isWindowsReparsePoint, nativeReparseProbeApplies } from "../lib/private-sqlite-path";
import { retryWindowsFileOperation } from "../lib/windows-atomic-replace";

export const HUB_SKILLS_DIRNAME = "skills";
export const HUB_SKILL_TREE_HASH_VERSION = "ocx-skill-tree-v1";
export const HUB_SKILL_ENTRYPOINT = "SKILL.md";

const MAX_ITEM_ID_LENGTH = 128;
const MAX_SEGMENT_UTF8_BYTES = 255;
const ITEM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const WINDOWS_RESERVED_STEM_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/;
const WINDOWS_FORBIDDEN_CHAR_RE = /[<>:"|?*]/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const READ_CHUNK_BYTES = 64 * 1024;
const NATIVE_REPARSE_PROBE = nativeReparseProbeApplies(process.platform, process.arch);
const DARWIN_OS_SYMLINKS = new Set(["/tmp", "/var", "/etc"]);

export type HubSkillPathErrorCode =
  | "EMPTY_PATH" | "INVALID_ITEM_ID" | "INVALID_CHARACTER" | "PATH_TRAVERSAL"
  | "WINDOWS_RESERVED_NAME" | "SEGMENT_TOO_LONG" | "CASE_COLLISION" | "PATH_CONFLICT"
  | "SYMLINK_REJECTED" | "ESCAPES_ROOT" | "UNSUPPORTED_FILE_TYPE";

export class HubSkillPathError extends Error {
  constructor(
    readonly code: HubSkillPathErrorCode,
    message: string,
    readonly offendingPath?: string,
  ) {
    super(message);
    this.name = "HubSkillPathError";
  }
}

export interface SkillFileEntry { readonly relativePath: string; readonly content: string | Uint8Array }
export interface NormalizedSkillFileEntry { readonly relativePath: string; readonly bytes: Uint8Array }
export interface StoredSkillSnapshot {
  readonly itemId: string; readonly skillDir: string; readonly treeSha256: string;
  readonly fileCount: number; readonly totalBytes: number; readonly files: readonly string[];
}
export interface LoadedSkillSnapshot extends StoredSkillSnapshot { readonly entries: readonly NormalizedSkillFileEntry[] }
export interface SkillFrontmatterResult {
  readonly hasFrontmatter: boolean; readonly fields: Readonly<Record<string, string>>; readonly body: string;
}
export interface SwapDirectoryResult {
  readonly swapped: boolean; readonly conflict?: "foreign" | "drifted"; readonly observedSha256?: string;
}

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function escapesRelative(rel: string): boolean {
  return rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../") || isAbsolute(rel);
}

function isReparseEntry(targetPath: string): boolean {
  if (!NATIVE_REPARSE_PROBE) return false;
  try { return isWindowsReparsePoint(targetPath); }
  catch { throw new HubSkillPathError("SYMLINK_REJECTED", `unable to verify reparse attributes: "${targetPath}"`, targetPath); }
}

export function isWindowsReservedSegment(segment: string): boolean {
  if (segment.length === 0) return false;
  if (segment.endsWith(".") || segment.endsWith(" ")) return true;
  const dotIndex = segment.indexOf(".");
  const rawStem = dotIndex === -1 ? segment : segment.slice(0, dotIndex);
  return WINDOWS_RESERVED_STEM_RE.test(rawStem.replace(/ +$/, ""));
}

function validatePathSegment(segment: string, fullPath: string): void {
  if (segment.length === 0 || segment === "." || segment === "..") {
    throw new HubSkillPathError("PATH_TRAVERSAL", `forbidden path segment "${segment}" in "${fullPath}"`, fullPath);
  }
  if (CONTROL_CHAR_RE.test(segment) || WINDOWS_FORBIDDEN_CHAR_RE.test(segment)) {
    throw new HubSkillPathError("INVALID_CHARACTER", `disallowed character in path "${fullPath}"`, fullPath);
  }
  if (Buffer.byteLength(segment, "utf8") > MAX_SEGMENT_UTF8_BYTES) {
    throw new HubSkillPathError("SEGMENT_TOO_LONG", `path segment exceeds 255 UTF-8 bytes in "${fullPath}"`, fullPath);
  }
  if (isWindowsReservedSegment(segment)) {
    throw new HubSkillPathError("WINDOWS_RESERVED_NAME", `Windows reserved name or trailing dot/space: "${segment}"`, fullPath);
  }
}

export function validateSkillItemId(itemId: string): string {
  if (typeof itemId !== "string" || itemId.length === 0 || itemId.length > MAX_ITEM_ID_LENGTH) {
    throw new HubSkillPathError("INVALID_ITEM_ID", `skill item id must be 1..=${MAX_ITEM_ID_LENGTH} chars`, itemId);
  }
  if (itemId.includes("/") || itemId.includes("\\")) {
    throw new HubSkillPathError("PATH_TRAVERSAL", `skill item id must not contain path separators: "${itemId}"`, itemId);
  }
  validatePathSegment(itemId, itemId);
  if (!ITEM_ID_RE.test(itemId)) throw new HubSkillPathError("INVALID_ITEM_ID", `invalid skill item id: "${itemId}"`, itemId);
  return itemId;
}

export function validateSkillRelativePath(relativePath: string): string {
  if (typeof relativePath !== "string" || relativePath.length === 0) {
    throw new HubSkillPathError("EMPTY_PATH", "skill relative path must be non-empty", relativePath);
  }
  if (CONTROL_CHAR_RE.test(relativePath)) {
    throw new HubSkillPathError("INVALID_CHARACTER", `control character in path "${relativePath}"`, relativePath);
  }
  if (
    relativePath.startsWith("/") || relativePath.startsWith("\\")
    || relativePath.endsWith("/") || relativePath.endsWith("\\")
    || WINDOWS_DRIVE_PREFIX_RE.test(relativePath) || isAbsolute(relativePath)
  ) {
    throw new HubSkillPathError("PATH_TRAVERSAL", `skill path must be relative without leading/trailing slashes: "${relativePath}"`, relativePath);
  }
  const segments = relativePath.split(/[\\/]/);
  for (const segment of segments) validatePathSegment(segment, relativePath);
  return segments.join("/");
}

function assertNoCaseOrUnicodeCollision(parentDirKey: string, segments: readonly string[]): void {
  const seenNfc = new Map<string, string>();
  const seenNfd = new Map<string, string>();
  const prefix = parentDirKey.length > 0 ? `${parentDirKey}/` : "";
  for (const seg of segments) {
    for (const [form, map] of [["NFC", seenNfc], ["NFD", seenNfd]] as const) {
      const key = seg.normalize(form).toLowerCase();
      const prev = map.get(key);
      if (prev !== undefined && prev !== seg) {
        throw new HubSkillPathError("CASE_COLLISION", `case/Unicode collision between "${prefix}${prev}" and "${prefix}${seg}"`, `${prefix}${seg}`);
      }
      map.set(key, seg);
    }
  }
}

export function normalizeAndValidateSkillFiles(files: readonly SkillFileEntry[]): NormalizedSkillFileEntry[] {
  const seenFiles = new Set<string>();
  const seenDirs = new Set<string>();
  const childrenByDir = new Map<string, Set<string>>();
  const normalized: NormalizedSkillFileEntry[] = [];
  const registerChild = (dirKey: string, name: string): void => {
    let bucket = childrenByDir.get(dirKey);
    if (!bucket) { bucket = new Set<string>(); childrenByDir.set(dirKey, bucket); }
    bucket.add(name);
  };

  for (const entry of files) {
    const rel = validateSkillRelativePath(entry.relativePath);
    if (seenFiles.has(rel)) throw new HubSkillPathError("PATH_CONFLICT", `duplicate skill file path "${rel}"`, rel);
    if (seenDirs.has(rel)) throw new HubSkillPathError("PATH_CONFLICT", `skill path "${rel}" conflicts with directory`, rel);
    const parts = rel.split("/");
    let prefix = "";
    for (let i = 0; i < parts.length - 1; i += 1) {
      registerChild(prefix, parts[i]!);
      prefix = prefix.length === 0 ? parts[i]! : `${prefix}/${parts[i]!}`;
      if (seenFiles.has(prefix)) throw new HubSkillPathError("PATH_CONFLICT", `skill directory "${prefix}" conflicts with file`, rel);
      seenDirs.add(prefix);
    }
    registerChild(prefix, parts[parts.length - 1]!);
    seenFiles.add(rel);
    const bytes = typeof entry.content === "string" ? Buffer.from(entry.content, "utf8") : new Uint8Array(entry.content);
    normalized.push({ relativePath: rel, bytes });
  }
  for (const [dirKey, names] of childrenByDir.entries()) assertNoCaseOrUnicodeCollision(dirKey, [...names]);
  normalized.sort((a, b) => compareCodeUnits(a.relativePath, b.relativePath));
  return normalized;
}

export function isPathInsideRoot(rootRealPath: string, candidateRealPath: string): boolean {
  const rel = relative(rootRealPath, candidateRealPath);
  return rel === "" || !escapesRelative(rel);
}

export function assertNoSymlinkAtPath(targetPath: string): boolean {
  let stat;
  try { stat = lstatSync(targetPath); }
  catch (error) { if (isMissingPathError(error)) return false; throw error; }
  if (stat.isSymbolicLink() || isReparseEntry(targetPath)) {
    throw new HubSkillPathError("SYMLINK_REJECTED", `symlink or reparse point rejected: "${targetPath}"`, targetPath);
  }
  return true;
}

/** Walks from filesystem root down to the deepest existing component, refusing any symlink/reparse ancestor. */
export function findNearestExistingAncestor(targetPath: string): string {
  const resolved = resolve(targetPath);
  const { root } = parse(resolved);
  const segments = resolved.slice(root.length).split(sep).filter(Boolean);
  let cursor = root;
  let lastExisting = root;
  for (let i = 0; i < segments.length; i += 1) {
    cursor = join(cursor, segments[i]!);
    let stat;
    try { stat = lstatSync(cursor); }
    catch (error) {
      if (isMissingPathError(error)) return lastExisting;
      throw error;
    }
    const darwinOsAlias = process.platform === "darwin" && i === 0 && DARWIN_OS_SYMLINKS.has(cursor);
    if (!darwinOsAlias && (stat.isSymbolicLink() || isReparseEntry(cursor))) {
      throw new HubSkillPathError("SYMLINK_REJECTED", `symlink or reparse point in ancestor chain: "${cursor}"`, cursor);
    }
    if (i < segments.length - 1 && !darwinOsAlias && !stat.isDirectory()) {
      throw new HubSkillPathError("UNSUPPORTED_FILE_TYPE", `non-directory ancestor component: "${cursor}"`, cursor);
    }
    lastExisting = cursor;
  }
  return lastExisting;
}

export function assertNoSymlinkInChain(rootDir: string, targetPath: string): string {
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(targetPath);
  const relFromRoot = relative(resolvedRoot, resolvedTarget);
  if (escapesRelative(relFromRoot)) {
    throw new HubSkillPathError("ESCAPES_ROOT", `target path "${targetPath}" escapes root "${rootDir}"`, targetPath);
  }
  findNearestExistingAncestor(resolvedRoot);
  const rootExists = assertNoSymlinkAtPath(resolvedRoot);
  if (rootExists && !lstatSync(resolvedRoot).isDirectory()) {
    throw new HubSkillPathError("UNSUPPORTED_FILE_TYPE", `root path is not a directory: "${resolvedRoot}"`, resolvedRoot);
  }
  const realRoot = rootExists ? realpathSync.native(resolvedRoot) : resolvedRoot;
  if (relFromRoot === "") return realRoot;

  let cursor = resolvedRoot;
  let lastExisting = realRoot;
  for (const seg of relFromRoot.split(sep).filter(Boolean)) {
    cursor = join(cursor, seg);
    if (!assertNoSymlinkAtPath(cursor)) continue;
    const realCursor = realpathSync.native(cursor);
    if (!isPathInsideRoot(realRoot, realCursor)) {
      throw new HubSkillPathError("ESCAPES_ROOT", `path component "${cursor}" resolves outside root "${realRoot}"`, cursor);
    }
    lastExisting = realCursor;
  }
  return lastExisting;
}

function createSubdirsNoSymlink(baseExistingDir: string, targetDir: string, mode: number): string {
  const rel = relative(baseExistingDir, targetDir);
  if (escapesRelative(rel)) throw new HubSkillPathError("ESCAPES_ROOT", `directory "${targetDir}" escapes "${baseExistingDir}"`, targetDir);
  const realBase = realpathSync.native(baseExistingDir);
  if (rel === "") return realBase;
  let cursor = baseExistingDir;
  for (const seg of rel.split(sep).filter(Boolean)) {
    cursor = join(cursor, seg);
    if (!assertNoSymlinkAtPath(cursor)) mkdirSync(cursor, { mode });
    else if (!lstatSync(cursor).isDirectory()) {
      throw new HubSkillPathError("UNSUPPORTED_FILE_TYPE", `expected directory at "${cursor}"`, cursor);
    }
    if (!isPathInsideRoot(realBase, realpathSync.native(cursor))) {
      throw new HubSkillPathError("ESCAPES_ROOT", `directory "${cursor}" escapes root "${realBase}"`, cursor);
    }
  }
  return realpathSync.native(targetDir);
}

export function ensureSafeDirectoryChain(rootDir: string, targetDir: string, mode = 0o755): string {
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(targetDir);
  if (escapesRelative(relative(resolvedRoot, resolvedTarget))) {
    throw new HubSkillPathError("ESCAPES_ROOT", `directory "${targetDir}" escapes root "${rootDir}"`, targetDir);
  }
  const existingAncestor = findNearestExistingAncestor(resolvedRoot);
  if (!assertNoSymlinkAtPath(resolvedRoot)) createSubdirsNoSymlink(existingAncestor, resolvedRoot, mode);
  if (!lstatSync(resolvedRoot).isDirectory()) {
    throw new HubSkillPathError("UNSUPPORTED_FILE_TYPE", `root path must be a real directory: "${resolvedRoot}"`, resolvedRoot);
  }
  return createSubdirsNoSymlink(resolvedRoot, resolvedTarget, mode);
}

export function readRegularFileNoFollow(filePath: string): { readonly bytes: Uint8Array; readonly mode: number } {
  // SECURITY: O_NOFOLLOW closes lstat-to-open TOCTOU; O_NONBLOCK prevents FIFO open hangs.
  const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  const nonBlock = typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0;
  if (noFollow === 0) assertNoSymlinkAtPath(filePath);
  let fd: number;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | noFollow | nonBlock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ELOOP") {
      throw new HubSkillPathError("SYMLINK_REJECTED", `symlink rejected during open: "${filePath}"`, filePath);
    }
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new HubSkillPathError("UNSUPPORTED_FILE_TYPE", `expected regular file at "${filePath}"`, filePath);
    const chunks: Buffer[] = [];
    const buf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return { bytes: Buffer.concat(chunks), mode: stat.mode & 0o777 };
  } finally {
    closeSync(fd);
  }
}

interface ScannedTree {
  readonly dirs: string[];
  readonly files: Array<{ readonly relativePath: string; readonly fullPath: string }>;
}

function scanSafeSkillTree(dirPath: string): ScannedTree {
  if (!assertNoSymlinkAtPath(dirPath)) throw new HubSkillPathError("EMPTY_PATH", `skill directory does not exist: "${dirPath}"`, dirPath);
  if (!lstatSync(dirPath).isDirectory()) throw new HubSkillPathError("UNSUPPORTED_FILE_TYPE", `skill path is not a directory: "${dirPath}"`, dirPath);
  const realRoot = realpathSync.native(dirPath);
  const dirs: string[] = [];
  const files: Array<{ readonly relativePath: string; readonly fullPath: string }> = [];

  const walk = (absDir: string, relPrefix: string): void => {
    const names = readdirSync(absDir).sort(compareCodeUnits);
    for (const name of names) validatePathSegment(name, relPrefix.length === 0 ? name : `${relPrefix}/${name}`);
    assertNoCaseOrUnicodeCollision(relPrefix, names);
    for (const name of names) {
      const childAbs = join(absDir, name);
      const childRel = relPrefix.length === 0 ? name : `${relPrefix}/${name}`;
      assertNoSymlinkAtPath(childAbs);
      const stat = lstatSync(childAbs);
      if (!isPathInsideRoot(realRoot, realpathSync.native(childAbs))) {
        throw new HubSkillPathError("ESCAPES_ROOT", `entry "${childRel}" escapes skill root`, childRel);
      }
      if (stat.isDirectory()) { dirs.push(childRel); walk(childAbs, childRel); }
      else if (stat.isFile()) files.push({ relativePath: childRel, fullPath: childAbs });
      else throw new HubSkillPathError("UNSUPPORTED_FILE_TYPE", `unsupported file type at "${childRel}"`, childRel);
    }
  };
  walk(dirPath, "");
  dirs.sort(compareCodeUnits);
  files.sort((a, b) => compareCodeUnits(a.relativePath, b.relativePath));
  return { dirs, files };
}

export function assertSafeSkillDirectoryTree(dirPath: string): void { scanSafeSkillTree(dirPath); }

function hashTreeManifest(dirs: readonly string[], files: readonly { readonly relativePath: string; readonly bytes: Uint8Array }[]): string {
  const hash = createHash("sha256");
  hash.update(`${HUB_SKILL_TREE_HASH_VERSION}\n`, "utf8");
  for (const dirRel of dirs) hash.update(`D\0${dirRel}\n`, "utf8");
  for (const entry of files) {
    const fileSha = createHash("sha256").update(entry.bytes).digest("hex");
    hash.update(`F\0${entry.relativePath}\0${entry.bytes.byteLength}\0${fileSha}\n`, "utf8");
  }
  return hash.digest("hex");
}

export function computeSkillTreeSha256(dirPath: string): string {
  const { dirs, files } = scanSafeSkillTree(dirPath);
  return hashTreeManifest(dirs, files.map(f => ({ relativePath: f.relativePath, bytes: readRegularFileNoFollow(f.fullPath).bytes })));
}

export function computeSkillFilesSha256(files: readonly SkillFileEntry[]): string {
  const normalized = normalizeAndValidateSkillFiles(files);
  const dirSet = new Set<string>();
  for (const entry of normalized) {
    const parts = entry.relativePath.split("/");
    let prefix = "";
    for (let i = 0; i < parts.length - 1; i += 1) {
      prefix = prefix.length === 0 ? parts[i]! : `${prefix}/${parts[i]!}`;
      dirSet.add(prefix);
    }
  }
  return hashTreeManifest([...dirSet].sort(compareCodeUnits), normalized);
}

export const hubSkillsRootForHome = (homeDir = getConfigDir()): string => join(homeDir, "hub", HUB_SKILLS_DIRNAME);
export const hubSkillDirForHome = (itemId: string, homeDir = getConfigDir()): string =>
  join(hubSkillsRootForHome(homeDir), validateSkillItemId(itemId));

export function stageSkillDirectory(
  parentDir: string,
  slug: string,
  files: readonly NormalizedSkillFileEntry[],
): { readonly stageDir: string; readonly treeSha256: string; readonly totalBytes: number } {
  const stageDir = join(parentDir, `.ocx-stage.${slug}.${process.pid}.${nextAtomicTempSequence()}.${randomUUID()}`);
  mkdirSync(stageDir, { mode: 0o755 });
  let totalBytes = 0;
  try {
    for (const entry of files) {
      const destPath = join(stageDir, ...entry.relativePath.split("/"));
      const destParent = dirname(destPath);
      if (destParent !== stageDir) mkdirSync(destParent, { recursive: true, mode: 0o755 });
      const fd = openSync(destPath, "wx", 0o644);
      try { writeFileSync(fd, entry.bytes); fsyncSync(fd); } finally { closeSync(fd); }
      totalBytes += entry.bytes.byteLength;
    }
    return { stageDir, treeSha256: computeSkillTreeSha256(stageDir), totalBytes };
  } catch (error) {
    rmSync(stageDir, { recursive: true, force: true });
    throw error;
  }
}

export function swapStagedDirectoryAtomic(
  stageDir: string,
  targetDir: string,
  slug: string,
  options: {
    readonly allowReplace?: boolean;
    readonly expectedWrittenSha256?: string | null;
    readonly onBeforePromoteRename?: (stageDir: string, targetDir: string, backupDir: string | null) => void;
  } = {},
): SwapDirectoryResult {
  const allowReplace = options.allowReplace ?? true;
  const parentDir = dirname(targetDir);
  let backupDir: string | null = null;
  const rollbackBackup = (): void => {
    if (backupDir === null) return;
    try { retryWindowsFileOperation({ run: () => renameSync(backupDir!, targetDir) }); syncParentDirectory(targetDir); }
    catch { /* rollback best-effort */ }
  };

  try {
    const targetExists = assertNoSymlinkAtPath(targetDir);
    if (targetExists) {
      if (!lstatSync(targetDir).isDirectory()) {
        throw new HubSkillPathError("UNSUPPORTED_FILE_TYPE", `target path is not a directory: "${targetDir}"`, targetDir);
      }
      if (!allowReplace) {
        const observedSha256 = computeSkillTreeSha256(targetDir);
        rmSync(stageDir, { recursive: true, force: true });
        return { swapped: false, conflict: "foreign", observedSha256 };
      }
      backupDir = join(parentDir, `.ocx-bak.${slug}.${process.pid}.${nextAtomicTempSequence()}.${randomUUID()}`);
      retryWindowsFileOperation({ run: () => renameSync(targetDir, backupDir!) });
      if (options.expectedWrittenSha256 !== undefined && options.expectedWrittenSha256 !== null) {
        const observedSha256 = computeSkillTreeSha256(backupDir);
        if (observedSha256 !== options.expectedWrittenSha256) {
          rollbackBackup();
          rmSync(stageDir, { recursive: true, force: true });
          return { swapped: false, conflict: "drifted", observedSha256 };
        }
      }
    }
    options.onBeforePromoteRename?.(stageDir, targetDir, backupDir);
    retryWindowsFileOperation({ run: () => renameSync(stageDir, targetDir) });
  } catch (error) {
    rollbackBackup();
    rmSync(stageDir, { recursive: true, force: true });
    throw error;
  }
  syncParentDirectory(targetDir);
  if (backupDir !== null) rmSync(backupDir, { recursive: true, force: true });
  return { swapped: true };
}

export function writeCanonicalSkill(homeDir: string, itemId: string, files: readonly SkillFileEntry[]): StoredSkillSnapshot {
  const safeId = validateSkillItemId(itemId);
  const normalized = normalizeAndValidateSkillFiles(files);
  const skillsRoot = hubSkillsRootForHome(homeDir);
  ensureSafeDirectoryChain(homeDir, skillsRoot, 0o700);
  const skillDir = join(skillsRoot, safeId);
  assertNoSymlinkInChain(homeDir, skillDir);
  const { stageDir, treeSha256, totalBytes } = stageSkillDirectory(skillsRoot, safeId, normalized);
  swapStagedDirectoryAtomic(stageDir, skillDir, safeId, { allowReplace: true });
  return { itemId: safeId, skillDir, treeSha256, fileCount: normalized.length, totalBytes, files: normalized.map(e => e.relativePath) };
}

export function readCanonicalSkill(homeDir: string, itemId: string): LoadedSkillSnapshot | null {
  const safeId = validateSkillItemId(itemId);
  const skillsRoot = hubSkillsRootForHome(homeDir);
  assertNoSymlinkInChain(homeDir, skillsRoot);
  if (!assertNoSymlinkAtPath(skillsRoot)) return null;
  const skillDir = join(skillsRoot, safeId);
  assertNoSymlinkInChain(homeDir, skillDir);
  if (!assertNoSymlinkAtPath(skillDir)) return null;
  const { dirs, files } = scanSafeSkillTree(skillDir);
  let totalBytes = 0;
  const entries: NormalizedSkillFileEntry[] = files.map(file => {
    const { bytes } = readRegularFileNoFollow(file.fullPath);
    totalBytes += bytes.byteLength;
    return { relativePath: file.relativePath, bytes };
  });
  return { itemId: safeId, skillDir, treeSha256: hashTreeManifest(dirs, entries), fileCount: entries.length, totalBytes, files: entries.map(e => e.relativePath), entries };
}

export function removeCanonicalSkill(homeDir: string, itemId: string): boolean {
  const safeId = validateSkillItemId(itemId);
  const skillsRoot = hubSkillsRootForHome(homeDir);
  assertNoSymlinkInChain(homeDir, skillsRoot);
  if (!assertNoSymlinkAtPath(skillsRoot)) return false;
  const skillDir = join(skillsRoot, safeId);
  assertNoSymlinkInChain(homeDir, skillDir);
  if (!assertNoSymlinkAtPath(skillDir)) return false;
  if (!lstatSync(skillDir).isDirectory()) {
    throw new HubSkillPathError("UNSUPPORTED_FILE_TYPE", `canonical skill path is not a directory: "${skillDir}"`, skillDir);
  }
  const trashDir = join(skillsRoot, `.ocx-trash.${safeId}.${process.pid}.${nextAtomicTempSequence()}.${randomUUID()}`);
  retryWindowsFileOperation({ run: () => renameSync(skillDir, trashDir) });
  syncParentDirectory(skillDir);
  rmSync(trashDir, { recursive: true, force: true });
  return true;
}

export function listCanonicalSkills(homeDir: string): string[] {
  const skillsRoot = hubSkillsRootForHome(homeDir);
  assertNoSymlinkInChain(homeDir, skillsRoot);
  if (!assertNoSymlinkAtPath(skillsRoot)) return [];
  const result: string[] = [];
  for (const entry of readdirSync(skillsRoot).sort(compareCodeUnits)) {
    if (entry.startsWith(".ocx-")) continue;
    const full = join(skillsRoot, entry);
    assertNoSymlinkAtPath(full);
    if (lstatSync(full).isDirectory()) result.push(validateSkillItemId(entry));
  }
  return result;
}

export function parseSkillFrontmatter(markdown: string): SkillFrontmatterResult {
  const strippedBom = markdown.startsWith("\uFEFF") ? markdown.slice(1) : markdown;
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(strippedBom);
  if (!match) return { hasFrontmatter: false, fields: {}, body: markdown };
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const colon = trimmed.indexOf(":");
    if (colon <= 0) continue;
    const key = trimmed.slice(0, colon).trim();
    let value = trimmed.slice(colon + 1).trim();
    if ((value.startsWith("\"") && value.endsWith("\"") && value.length >= 2) || (value.startsWith("'") && value.endsWith("'") && value.length >= 2)) {
      value = value.slice(1, -1);
    }
    fields[key] = value;
  }
  return { hasFrontmatter: true, fields, body: strippedBom.slice(match[0].length) };
}
