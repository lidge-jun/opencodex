import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import fs, { lstat, mkdir, open, readdir, realpath, rm, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isPathWithinRoot } from "../agy-delegation/workspace";
import { transientWindowsReplaceCode } from "../lib/windows-atomic-replace";

export const FILE_PART_BYTES = 16 * 1024 * 1024;
export const FILE_PART_TIMEOUT_MS = 15 * 60_000;
export const MAX_CODE_CHARS = 1_000_000;

type LocalFileErrorCode = "path_not_allowed" | "name_not_usable" | "file_not_found" | "not_a_file" | "file_exists" | "file_changed" | "code_file_invalid" | "file_not_saved";

export class LocalFileError extends Error {
  constructor(readonly code: LocalFileErrorCode, message: string) {
    super(message);
    this.name = "LocalFileError";
  }
}

export interface AllowedFolders {
  folders: string[];
  openCodexHome: string | null;
}

async function realFolder(path: string, automatic = false): Promise<string | null> {
  try {
    const real = await fs.realpath(path);
    if (automatic && process.platform === "win32" && !isWindowsProjectPath(real)) return null;
    return (await stat(real)).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

interface FolderSources {
  roots: readonly string[];
  clientRoots: readonly string[];
  cwd: string;
  openCodexHome: string;
  home?: string;
}

function isWindowsProjectPath(path: string): boolean {
  return /^[a-z]:[\\/]/i.test(path) && path.slice(3).split(/[\\/]/).every(
    part => part === "." || part === ".." || !UNUSABLE_ON_WINDOWS.test(part),
  );
}

function automaticProjectPaths({ clientRoots, cwd }: FolderSources): string[] {
  const paths = clientRoots.length === 0 ? [cwd] : clientRoots.flatMap(uri => {
    try {
      if (!uri.startsWith("file:")) return [];
      const url = new URL(uri);
      return url.hostname ? [] : [fileURLToPath(url)];
    } catch { return []; }
  });
  return process.platform === "win32" ? paths.filter(isWindowsProjectPath) : paths;
}

export async function resolveAllowedFolders(sources: FolderSources): Promise<AllowedFolders> {
  const openCodexHome = await realFolder(sources.openCodexHome);
  const automatic = sources.roots.length === 0;
  const paths = automatic ? automaticProjectPaths(sources) : sources.roots;
  const real = await Promise.all(paths.map(path => realFolder(path, automatic)));
  const candidates = [...new Set(real.filter(folder => folder !== null))];
  if (!automatic) return { folders: candidates, openCodexHome };
  const home = await realFolder(sources.home ?? homedir());
  const folders = candidates.filter(folder => parse(folder).root !== folder
    && (home === null || !isPathWithinRoot(home, folder))
    && (openCodexHome === null || !isPathWithinRoot(folder, openCodexHome)));
  return { folders, openCodexHome };
}

function notAllowed(path: string, { folders }: AllowedFolders): LocalFileError {
  return new LocalFileError("path_not_allowed", folders.length === 0
    ? "Local files are not available: this client named no project folder. The user can allow one with: ocx colab connect <client> --root <folder>"
    : `${path} is outside the folders this server may use: ${folders.join(", ")}`);
}

function assertInside(real: string, path: string, allowed: AllowedFolders): void {
  if (allowed.openCodexHome !== null && isPathWithinRoot(real, allowed.openCodexHome)) throw notAllowed(path, allowed);
  if (!allowed.folders.some(folder => isPathWithinRoot(real, folder))) throw notAllowed(path, allowed);
}

function absolutePath(path: string, allowed: AllowedFolders): string {
  if (allowed.folders.length === 0 || path.includes("\0")) throw notAllowed(path, allowed);
  const absolute = isAbsolute(path) ? resolve(path) : resolve(allowed.folders[0]!, path);
  if (process.platform === "win32") {
    const network = /^[\\/]{2}/.test(absolute) && !allowed.folders.some(folder => isPathWithinRoot(absolute, folder));
    if (network || absolute.slice(parse(absolute).root.length).includes(":")) throw notAllowed(path, allowed);
  }
  return absolute;
}

const isMissing = (error: unknown): boolean => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

async function standsAt(handle: FileHandle, real: string): Promise<boolean> {
  return stillAt(await handle.stat({ bigint: true }), real);
}

async function stillAt(opened: BigIntStats, real: string): Promise<boolean> {
  const there = await lstat(real, { bigint: true });
  return opened.isFile() && there.isFile() && opened.dev === there.dev && opened.ino === there.ino && await realpath(real) === real;
}

interface LocalSource {
  name: string;
  size: number;
  read(buffer: Uint8Array, offset: number): Promise<void>;
  close(): Promise<void>;
}

export async function openLocalFile(path: string, allowed: AllowedFolders): Promise<LocalSource> {
  const absolute = absolutePath(path, allowed);
  let handle: FileHandle | undefined;
  try {
    const real = await realpath(absolute);
    assertInside(real, path, allowed);
    if (!(await lstat(real)).isFile()) throw new LocalFileError("not_a_file", `${path} is not a file. Pack a folder into one archive first.`);
    handle = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    if (!await standsAt(handle, real)) throw new LocalFileError("file_changed", `${path} was replaced while it was opened. Try again.`);
  } catch (error) {
    await handle?.close();
    if (error instanceof LocalFileError) throw error;
    if (isMissing(error)) throw new LocalFileError("file_not_found", `${path} does not exist.`);
    throw new LocalFileError("file_not_found", `${path} could not be opened.`);
  }
  const file = handle;
  return {
    name: basename(absolute),
    size: (await file.stat()).size,
    async read(buffer, offset) {
      for (let done = 0; done < buffer.byteLength;) {
        const { bytesRead } = await file.read(buffer, done, buffer.byteLength - done, offset + done);
        if (bytesRead === 0) throw new LocalFileError("file_changed", `${path} became shorter while it was read. Try again.`);
        done += bytesRead;
      }
    },
    close: () => file.close(),
  };
}

export async function readCodeFile(path: string, allowed: AllowedFolders): Promise<string> {
  const file = await openLocalFile(path, allowed);
  try {
    if (file.size > MAX_CODE_CHARS * 4) throw new LocalFileError("code_file_invalid", `${path} is too long for code. Upload it with colab_upload and run it there.`);
    const bytes = new Uint8Array(file.size);
    await file.read(bytes, 0);
    let code: string;
    try { code = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { throw new LocalFileError("code_file_invalid", `${path} is not UTF-8 text.`); }
    if (code.length > MAX_CODE_CHARS) throw new LocalFileError("code_file_invalid", `${path} is too long for code. Upload it with colab_upload and run it there.`);
    return code;
  } finally {
    await file.close();
  }
}

const UNUSABLE_ON_WINDOWS = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9\u00b9\u00b2\u00b3])[ ]*(?:\.|$)|[. ]$|[<>:"|?*\u0000-\u001f]/i;

function assertUsableName(name: string): void {
  if (process.platform !== "win32" || !UNUSABLE_ON_WINDOWS.test(name)) return;
  throw new LocalFileError("name_not_usable", `"${name}" cannot be used as the name of a file or folder on Windows. Give a local path with another name.`);
}

async function realParent(absolute: string, path: string, allowed: AllowedFolders): Promise<string> {
  const missing: string[] = [];
  let existing = dirname(absolute);
  for (;;) {
    try {
      const real = await realpath(existing);
      assertInside(join(real, ...missing), path, allowed);
      if (missing.length === 0) return real;
      missing.forEach(assertUsableName);
      await mkdir(join(real, ...missing), { recursive: true });
      const created = await realpath(join(real, ...missing));
      assertInside(created, path, allowed);
      return created;
    } catch (error) {
      if (!isMissing(error) || dirname(existing) === existing) throw error;
      missing.unshift(basename(existing));
      existing = dirname(existing);
    }
  }
}

export interface LocalTarget {
  path: string;
  write(part: Uint8Array): Promise<void>;
  touch(): Promise<void>;
  commit(signal?: AbortSignal, authorize?: () => Promise<FileGrant>): Promise<void>;
  discard(): Promise<void>;
}

const exists = async (path: string) => lstat(path).catch((error: unknown) => { if (isMissing(error)) return null; throw error; });

function alreadyThere(path: string): LocalFileError {
  return new LocalFileError("file_exists", `${path} exists already. Give another path, or set overwrite to true.`);
}

const taken = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "EEXIST";

type FileSubmission = <T>(issue: () => Promise<T>) => Promise<T>;
export type FileGrant = <T>(issue: () => Promise<T>) => Promise<T> | "refresh";
class AccessCheckFailed extends Error {}

async function publishNew(temporary: string, target: string, path: string, publish: FileSubmission, signal?: AbortSignal): Promise<void> {
  let attempted = false;
  try {
    await publish(() => {
      attempted = true;
      return fs.link(temporary, target);
    });
  } catch (error) {
    if (!attempted) throw error;
    if (taken(error)) throw alreadyThere(path);
    await copyToNew(temporary, target, path, publish, signal);
  }
  await fs.rm(temporary, { force: true }).catch(() => undefined);
}

async function emptyCopy(copy: FileHandle): Promise<void> {
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try { return await copy.truncate(0); }
    catch (error) {
      if (attempt === 5 || !transientWindowsReplaceCode(process.platform, error)) return;
      await Bun.sleep(50 * attempt);
    }
  }
}

async function copyToNew(temporary: string, target: string, path: string, publish: FileSubmission, signal?: AbortSignal): Promise<void> {
  const from = await fs.open(temporary, "r");
  let to: FileHandle | undefined;
  try {
    try {
      to = await publish(() => fs.open(target, "wx")).catch((error: unknown) => { throw taken(error) ? alreadyThere(path) : error; });
      const buffer = new Uint8Array(1024 * 1024);
      for (;;) {
        signal?.throwIfAborted();
        const { bytesRead } = await from.read(buffer, 0, buffer.byteLength, null);
        if (bytesRead === 0) break;
        for (let done = 0; done < bytesRead;) done += (await to.write(buffer, done, bytesRead - done)).bytesWritten;
      }
      await to.sync();
      signal?.throwIfAborted();
    } catch (error) {
      if (to) await emptyCopy(to);
      throw error;
    } finally {
      await Promise.all([to?.close(), from.close()]);
    }
  } catch (error) {
    if (!to) throw error;
    throw new LocalFileError("file_not_saved", "The download could not be saved. An empty or incomplete file may remain at the destination. Check it before retrying.");
  }
}

async function publishOver(temporary: string, target: string, publish: FileSubmission): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try { return await publish(() => fs.rename(temporary, target)); }
    catch (error) {
      if (attempt === 5 || !transientWindowsReplaceCode(process.platform, error)) throw error;
      await Bun.sleep(50 * attempt);
    }
  }
}

const UNFINISHED = /^\.ocx-colab-[0-9a-f-]{36}\.part$/;

async function removeAbandoned(folder: string, now: number): Promise<void> {
  for (const name of (await readdir(folder)).filter(entry => UNFINISHED.test(entry))) {
    const path = join(folder, name);
    const found = await lstat(path);
    if (found.isFile() && now - found.mtimeMs > 2 * FILE_PART_TIMEOUT_MS) await rm(path);
  }
}

export async function createLocalFile(path: string, fallbackName: string, overwrite: boolean, allowed: AllowedFolders): Promise<LocalTarget> {
  const notSaved = (error: unknown): LocalFileError => error instanceof LocalFileError ? error
    : new LocalFileError("file_not_saved", `${path} could not be saved. Check that the folder can be written, the disk is not full and no program has the file open.`);
  let absolute = absolutePath(path, allowed);
  try {
    if (await realFolder(absolute)) {
      assertInside(await realpath(absolute), path, allowed);
      assertUsableName(fallbackName);
      absolute = absolutePath(join(absolute, fallbackName), allowed);
    }
    assertUsableName(basename(absolute));
    const parent = await realParent(absolute, path, allowed);
    const target = join(parent, basename(absolute));
    assertInside(target, path, allowed);
    const present = await exists(target);
    if (present?.isDirectory()) throw new LocalFileError("not_a_file", `${path} is a folder.`);
    if (present && !overwrite) throw alreadyThere(path);
    const temporary = join(parent, `.ocx-colab-${randomUUID()}.part`);
    const handle = await open(temporary, "wx");
    await handle.stat().then(({ mtimeMs }) => removeAbandoned(parent, mtimeMs)).catch(() => undefined);
    let state: "open" | "closed" | "done" = "open";
    let staged: BigIntStats | undefined;
    const discard = async (): Promise<void> => {
      if (state === "done") return;
      if (state === "open") {
        try { staged ??= await handle.stat({ bigint: true }); }
        finally { await handle.close(); }
      }
      state = "done";
      if (staged && await stillAt(staged, temporary).catch(() => false)) await rm(temporary, { force: true });
    };
    return {
      path: target,
      async write(part) {
        try {
          for (let done = 0; done < part.byteLength;) done += (await handle.write(part, done, part.byteLength - done)).bytesWritten;
        } catch (error) { throw notSaved(error); }
      },
      async touch() {
        const now = new Date();
        await handle.utimes(now, now).catch(error => { throw notSaved(error); });
      },
      async commit(signal, authorize) {
        try {
          signal?.throwIfAborted();
          await handle.sync();
          const opened = await handle.stat({ bigint: true });
          staged = opened;
          await handle.close();
          state = "closed";
          const publish: FileSubmission = async issue => {
            for (let attempt = 0; attempt < 2; attempt++) {
              signal?.throwIfAborted();
              let permission: FileGrant | undefined;
              try { permission = await authorize?.(); }
              catch (cause) { throw new AccessCheckFailed("Could not confirm file access", { cause }); }
              if (await realpath(parent) !== parent || !await stillAt(opened, temporary)) {
                throw new LocalFileError("file_changed", `The folder or staged file of ${path} changed during the download. Try again.`);
              }
              signal?.throwIfAborted();
              if (!authorize) return issue();
              try {
                if (!permission) throw new Error("Missing file permission");
                const submitted = permission(issue);
                if (submitted !== "refresh") return submitted;
              }
              catch (cause) { throw new AccessCheckFailed("Could not confirm file access", { cause }); }
            }
            throw new LocalFileError("file_not_saved", "The download permission kept changing. No file was submitted.");
          };
          if (overwrite) await publishOver(temporary, target, publish);
          else await publishNew(temporary, target, path, publish, signal);
          state = "done";
        } catch (error) {
          await discard();
          if (error instanceof AccessCheckFailed) throw error.cause;
          throw notSaved(error);
        }
      },
      discard,
    };
  } catch (error) {
    throw notSaved(error);
  }
}
