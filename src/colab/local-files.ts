/**
 * Local files of the Google Colab tools. The MCP process reads and writes them itself, so the
 * running proxy never opens a path an agent names.
 *
 * A file is reached only inside the allowed folders: the path is resolved to its real place first,
 * so no symbolic link or Windows junction leads out, and after opening, the open file is compared
 * with that place again. Contents pass through in parts, never as a whole.
 */
import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import fs, { lstat, mkdir, open, readdir, realpath, rm, stat, type FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isPathWithinRoot } from "../agy-delegation/workspace";
import { transientWindowsReplaceCode } from "../lib/windows-atomic-replace";

/** One request to the proxy carries at most this much of a file. */
export const FILE_PART_BYTES = 16 * 1024 * 1024;
/** One part goes through the proxy to Google, over the user's own line. */
export const FILE_PART_TIMEOUT_MS = 15 * 60_000;
/** `colab_run` sends code as JSON; anything longer belongs in an uploaded file. */
export const MAX_CODE_CHARS = 1_000_000;

export type LocalFileErrorCode = "path_not_allowed" | "name_not_usable" | "file_not_found" | "not_a_file" | "file_exists" | "file_changed" | "code_file_invalid" | "file_not_saved";

/** Text for the agent. It names only paths the agent gave and the allowed folders. */
export class LocalFileError extends Error {
  constructor(readonly code: LocalFileErrorCode, message: string) {
    super(message);
    this.name = "LocalFileError";
  }
}

export interface AllowedFolders {
  /** Real paths. Relative paths start at the first one. */
  folders: string[];
  /** Kept out also when it lies inside an allowed folder: it holds the sign-ins. */
  openCodexHome: string | null;
}

async function realFolder(path: string, automatic = false): Promise<string | null> {
  try {
    const real = await realpath(path);
    if (automatic && process.platform === "win32" && !isWindowsProjectPath(real)) return null;
    return (await stat(real)).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

export interface FolderSources {
  /** `--root` values. They win over everything else. */
  roots: readonly string[];
  /** `file:` addresses the client offers as its MCP roots. */
  clientRoots: readonly string[];
  cwd: string;
  openCodexHome: string;
  home?: string;
}

// Even probing a UNC path can send credentials. Require a drive and an absolute
// path on that drive, excluding device names and alternate streams as well.
function isWindowsProjectPath(path: string): boolean {
  return /^[a-z]:[\\/]/i.test(path) && path.slice(3).split(/[\\/]/).every(
    part => part === "." || part === ".." || !UNUSABLE_ON_WINDOWS.test(part),
  );
}

/** Select automatic candidates without touching the file system. An invalid offer never enables cwd. */
export function automaticProjectPaths({ clientRoots, cwd }: Pick<FolderSources, "clientRoots" | "cwd">, windows = process.platform === "win32"): string[] {
  const paths = clientRoots.length === 0 ? [cwd] : clientRoots.flatMap(uri => {
    try {
      if (!uri.startsWith("file:")) return [];
      const url = new URL(uri);
      return url.hostname ? [] : [fileURLToPath(url)];
    } catch { return []; }
  });
  return windows ? paths.filter(isWindowsProjectPath) : paths;
}

export async function resolveAllowedFolders(sources: FolderSources): Promise<AllowedFolders> {
  const openCodexHome = await realFolder(sources.openCodexHome);
  const automatic = sources.roots.length === 0;
  const paths = automatic ? automaticProjectPaths(sources) : sources.roots;
  const real = await Promise.all(paths.map(path => realFolder(path, automatic)));
  const candidates = [...new Set(real.filter(folder => folder !== null))];
  if (!automatic) return { folders: candidates, openCodexHome };
  // A client can advertise its startup folder as a root. Apply the same project checks
  // to both sources, without substituting an unrelated cwd for a rejected folder.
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

/** The absolute path, before anything is touched. */
function absolutePath(path: string, allowed: AllowedFolders): string {
  if (allowed.folders.length === 0 || path.includes("\0")) throw notAllowed(path, allowed);
  const absolute = isAbsolute(path) ? resolve(path) : resolve(allowed.folders[0]!, path);
  if (process.platform === "win32") {
    // Looking at a network path already signs in to that computer, and "file:name" is a hidden stream.
    const network = /^[\\/]{2}/.test(absolute) && !allowed.folders.some(folder => isPathWithinRoot(absolute, folder));
    if (network || absolute.slice(parse(absolute).root.length).includes(":")) throw notAllowed(path, allowed);
  }
  return absolute;
}

const isMissing = (error: unknown): boolean => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

/** Whether `handle` is the regular file that stands at `real`, reached through no link. */
async function standsAt(handle: FileHandle, real: string): Promise<boolean> {
  return stillAt(await handle.stat({ bigint: true }), real);
}

async function stillAt(opened: BigIntStats, real: string): Promise<boolean> {
  const there = await lstat(real, { bigint: true });
  return opened.isFile() && there.isFile() && opened.dev === there.dev && opened.ino === there.ino && await realpath(real) === real;
}

export interface LocalSource {
  name: string;
  size: number;
  /** Fill `buffer` from `offset` on. Refuses when the file became shorter. */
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
    // Without waiting: opening a pipe put there since would hang until somebody writes to it.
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

/** Device names, a dot or a space at the end and these characters: Windows would store them for us, but most programs could not open the file again. */
const UNUSABLE_ON_WINDOWS = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9\u00b9\u00b2\u00b3])[ ]*(?:\.|$)|[. ]$|[<>:"|?*\u0000-\u001f]/i;

function assertUsableName(name: string): void {
  if (process.platform !== "win32" || !UNUSABLE_ON_WINDOWS.test(name)) return;
  throw new LocalFileError("name_not_usable", `"${name}" cannot be used as the name of a file or folder on Windows. Give a local path with another name.`);
}

/** The real path of a folder below an allowed one, created where it is missing. */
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
      // Read again: only what stands there now counts.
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
  /** The full path the file will have. */
  path: string;
  write(part: Uint8Array): Promise<void>;
  /** Keep a staged result from aging out while the source is being verified. */
  touch(): Promise<void>;
  /**
   * Give the finished file its name. Until then nothing stands at `path`. It takes one step, except
   * for a new file on a volume without hard links, where the content is copied under the name.
   */
  commit(signal?: AbortSignal, authorize?: () => Promise<FileGrant>): Promise<void>;
  /** Forget an unfinished file. Harmless after `commit`. */
  discard(): Promise<void>;
}

const exists = async (path: string) => lstat(path).catch((error: unknown) => { if (isMissing(error)) return null; throw error; });

function alreadyThere(path: string): LocalFileError {
  return new LocalFileError("file_exists", `${path} exists already. Give another path, or set overwrite to true.`);
}

const taken = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "EEXIST";

/** Issue the file operation synchronously. Its completion is awaited outside the policy lock. */
type FileSubmission = <T>(issue: () => Promise<T>) => Promise<T>;
/** Only a stale, unused grant can request a new decision and a fresh path check. */
export type FileGrant = <T>(issue: () => Promise<T>) => Promise<T> | "refresh";
/** Keep a policy refusal distinct from a filesystem error. */
class AccessCheckFailed extends Error {}

/** Fails when the name is taken, without a moment in which another file could be replaced. */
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
    // For example FAT32, exFAT or a cloud drive: no hard links.
    await copyToNew(temporary, target, path, publish, signal);
  }
  // The file is saved now. What another program still holds goes with a later download.
  await fs.rm(temporary, { force: true }).catch(() => undefined);
}

/**
 * Only the open handle identifies our copy. Even after an identity check another writer can take
 * the name before an unlink. Leave the entry in place and try to clear our bytes by handle.
 */
async function emptyCopy(copy: FileHandle): Promise<void> {
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try { return await copy.truncate(0); }
    catch (error) {
      if (attempt === 5 || !transientWindowsReplaceCode(process.platform, error)) return;
      await Bun.sleep(50 * attempt);
    }
  }
}

/**
 * Write the content into a file that this call creates itself. A rename onto a reserved name could
 * replace what another writer put there meanwhile; here such a file is never written to or removed.
 */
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

/** Replace what stands at the name. On Windows a virus scanner can hold the old file for a moment. */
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

/**
 * Remove unfinished downloads of processes that were ended hard. A running one writes at least once
 * per part, so a file that rests much longer has no owner. `now` is the time of the same file system.
 */
async function removeAbandoned(folder: string, now: number): Promise<void> {
  for (const name of (await readdir(folder)).filter(entry => UNFINISHED.test(entry))) {
    const path = join(folder, name);
    const found = await lstat(path);
    if (found.isFile() && now - found.mtimeMs > 2 * FILE_PART_TIMEOUT_MS) await rm(path);
  }
}

/** `fallbackName` is used when `path` is an existing folder. */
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
    // Somebody else may be faster, or the file may be held: it is only tidying up.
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
              // Check the path after the proxy answers, including on a retry or copy fallback.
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
