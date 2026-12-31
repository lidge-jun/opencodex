import { dlopen, ptr, read, type Pointer } from "bun:ffi";
import { lstatSync, mkdirSync, readdirSync, readlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { win32 } from "node:path";
import { resolveTrustedWindowsSystemDirectory } from "../../src/lib/windows-elevation";

export const WORK_DIR_PREFIX = "ocx-fixture-home-";
export class CaptureRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CaptureRefusal";
  }
}

export interface FolderEntry {
  readonly name: string;
  readonly link: boolean;
}

export interface IsolationContext {
  /** Every spelling of the user's real profile folder. The first one is the account's own. */
  readonly homes: readonly string[];
  /** Real state folders that live somewhere else, such as a custom OPENCODEX_HOME. */
  readonly stateRoots: readonly string[];
  readonly tempDir: string;
  /** What a folder holds. This opens the folder and none of its entries. Null when there is no such folder. */
  readonly list: (folder: string) => readonly FolderEntry[] | null;
  /** Where a link leads, read from the link itself. */
  readonly readLink: (path: string) => string;
}

const HOME_STATE_FOLDERS = [".opencodex", ".codex", ".claude", ".grok"];

function listFolder(folder: string): FolderEntry[] | null {
  try {
    return readdirSync(folder, { withFileTypes: true }).map(entry => ({ name: entry.name, link: entry.isSymbolicLink() }));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw new CaptureRefusal("a folder on the way to a chosen path cannot be listed, so it cannot be checked");
  }
}

/**
 * The profile folder Windows records for this account, asked for by the process token.
 *
 * Bun's homedir() and userInfo() both answer with USERPROFILE, so in a shell that rewrote it they would hide the
 * real home from this guard. Without an answer from Windows the capture refuses to run.
 */
export function accountProfile(): string {
  if (process.platform !== "win32") return homedir();
  const TOKEN_QUERY = 0x0008;
  const MAX_PATH_UNITS = 32_768;
  const system = resolveTrustedWindowsSystemDirectory();
  const kernel = dlopen(win32.join(system, "kernel32.dll"), {
    GetCurrentProcess: { args: [], returns: "ptr" }, CloseHandle: { args: ["ptr"], returns: "i32" },
  });
  const security = dlopen(win32.join(system, "advapi32.dll"), { OpenProcessToken: { args: ["ptr", "u32", "ptr"], returns: "i32" } });
  const profiles = dlopen(win32.join(system, "userenv.dll"), { GetUserProfileDirectoryW: { args: ["ptr", "ptr", "ptr"], returns: "i32" } });
  const handle = Buffer.alloc(8);
  const refusal = "Windows did not name this account's profile folder, so the real home cannot be protected";
  if (security.symbols.OpenProcessToken(kernel.symbols.GetCurrentProcess(), TOKEN_QUERY, ptr(handle)) === 0) {
    throw new CaptureRefusal(refusal);
  }
  const token = read.ptr(ptr(handle), 0) as Pointer;
  try {
    const size = Buffer.alloc(4);
    size.writeUInt32LE(MAX_PATH_UNITS);
    const text = Buffer.alloc(MAX_PATH_UNITS * 2);
    const found = profiles.symbols.GetUserProfileDirectoryW(token, ptr(text), ptr(size)) !== 0;
    const path = found ? text.toString("utf16le").split("\0")[0] ?? "" : "";
    if (!/^[A-Za-z]:\\./.test(path)) throw new CaptureRefusal(refusal);
    return path;
  } finally {
    kernel.symbols.CloseHandle(token);
  }
}

export function machineIsolationContext(env: NodeJS.ProcessEnv = process.env): IsolationContext {
  const homes = [accountProfile(), homedir(), env.USERPROFILE, env.HOME, env.OCX_REAL_HOME];
  const stateRoots = [
    env.OPENCODEX_HOME, env.CODEX_HOME, env.CLAUDE_CONFIG_DIR, env.OCX_REAL_CLAUDE_CONFIG_DIR, env.GROK_HOME,
  ];
  return {
    homes: absoluteFolders(homes), stateRoots: absoluteFolders(stateRoots), tempDir: tmpdir(),
    list: listFolder, readLink: path => readlinkSync(path),
  };
}

/** Each folder as an absolute path, read the way OpenCodex reads it: ~ is the home, a relative path starts here. */
function absoluteFolders(paths: readonly (string | undefined)[]): string[] {
  const named = paths.map(path => path?.trim() ?? "").filter(path => path !== "");
  return [...new Set(named.map(path =>
    win32.resolve(withoutDevicePrefix(/^~(?:[\\/]|$)/.test(path) ? homedir() + path.slice(1) : path))))];
}

function withoutDevicePrefix(path: string): string {
  return path.replace(/^\\\\[?.]\\UNC\\/i, "\\\\").replace(/^\\\\[?.]\\(?=[A-Za-z]:)/, "").replace(/^\\\?\?\\(?=[A-Za-z]:)/, "");
}

/** Whether child is parent or sits below it. win32.relative compares names without case, as Windows does. */
function isWithin(parent: string, child: string): boolean {
  const rel = win32.relative(parent, child);
  return rel === "" || (!win32.isAbsolute(rel) && rel !== ".." && !rel.startsWith("..\\"));
}

function samePath(a: string, b: string): boolean {
  return win32.relative(a, b) === "";
}

function namesBelowDrive(path: string): string[] {
  return win32.resolve(path).slice(3).split("\\").filter(Boolean);
}

/**
 * Only the account's own drive is accepted. Any other letter can stand for a folder or a network share, and
 * finding out which would mean opening it.
 */
function assertPlainWindowsPath(label: string, path: string, context: IsolationContext): void {
  if (!/^[A-Za-z]:[\\/]/.test(path)) {
    throw new CaptureRefusal(label + " must be an absolute path on a drive letter");
  }
  // Windows drops a trailing dot or space from a name, so such a spelling can name a protected folder.
  const names = path.slice(3).split(/[\\/]+/).filter(name => name !== "" && name !== "." && name !== "..");
  if (names.some(name => /[. ]$/.test(name) || name.includes(":"))) {
    throw new CaptureRefusal(label + " contains a name that Windows would rewrite");
  }
  if (path[0]?.toLowerCase() !== context.homes[0]?.[0]?.toLowerCase()) {
    throw new CaptureRefusal(label + " must be on the same drive as the user profile");
  }
}

function assertNotInRealState(label: string, path: string, context: IsolationContext): void {
  for (const home of context.homes) for (const folder of HOME_STATE_FOLDERS) {
    if (isWithin(win32.join(home, folder), path)) {
      throw new CaptureRefusal(label + " is inside a real user home (" + folder + ")");
    }
  }
  if (context.stateRoots.some(root => isWithin(root, path))) {
    throw new CaptureRefusal(label + " overlaps a state folder this environment already uses");
  }
}

/** Refuse a path that is a real home, contains one, or sits in the state one holds. */
function assertOutsideRealState(label: string, path: string, context: IsolationContext, mayContainState: boolean): void {
  if (context.homes.some(home => isWithin(path, home))) {
    throw new CaptureRefusal(label + " is a real user home or contains one");
  }
  assertNotInRealState(label, path, context);
  if (!mayContainState && context.stateRoots.some(root => isWithin(path, root))) {
    throw new CaptureRefusal(label + " overlaps a state folder this environment already uses");
  }
}

function findEntry(label: string, entries: readonly FolderEntry[] | null, name: string): FolderEntry | undefined {
  const entry = entries?.find(candidate => candidate.name.toLowerCase() === name.toLowerCase());
  // Windows also answers to a short name such as OPENCO~1, which a listing does not show.
  if (!entry && entries && /~\d/.test(name)) {
    throw new CaptureRefusal(label + " uses a short 8.3 name; write the full name");
  }
  return entry;
}

/**
 * Refuse to run when a real state folder is reached through a link or lies on another drive. It would then also
 * exist under a path that looks unrelated, and only opening it could tell which.
 */
function assertRealStateHasNoAlias(context: IsolationContext): void {
  const isState = (path: string): boolean => {
    try {
      assertNotInRealState("", path, context);
      return false;
    } catch {
      return true;
    }
  };
  for (const folder of [...context.homes, ...context.stateRoots]) {
    assertPlainWindowsPath("a real user home or its state", folder, context);
    let current = win32.parse(folder).root;
    let found = true;
    for (const name of namesBelowDrive(folder)) {
      // Everything below a state folder is protected by that folder already.
      const entry = isState(current) ? undefined : findEntry("a real user home or its state", context.list(current), name);
      if (entry?.link) throw new CaptureRefusal("a real user home or its state is reached through a link");
      if (!entry) {
        found = false;
        break;
      }
      current = win32.join(current, entry.name);
    }
    if (!found || isState(current)) continue;
    const linked = context.list(current)?.find(entry => entry.link && HOME_STATE_FOLDERS.includes(entry.name.toLowerCase()));
    if (linked) throw new CaptureRefusal("a real user home keeps " + linked.name + " behind a link");
  }
}

/** Follow links one folder at a time, and stop with a refusal before entering a protected folder. */
function followLinks(label: string, path: string, context: IsolationContext): string {
  const root = win32.parse(win32.resolve(path)).root;
  let current = root;
  let names = namesBelowDrive(path);
  for (let hops = 0; names.length > 0;) {
    const [name = "", ...rest] = names;
    const next = win32.join(current, name);
    assertNotInRealState(label, next, context);
    const entry = findEntry(label, context.list(current), name);
    if (!entry) return win32.join(current, ...names);
    if (!entry.link) {
      current = win32.join(current, entry.name);
      names = rest;
      continue;
    }
    hops += 1;
    if (hops > 32) throw new CaptureRefusal(label + " goes through too many links");
    const target = win32.resolve(current, withoutDevicePrefix(context.readLink(next)));
    assertPlainWindowsPath(label, target, context);
    current = root;
    names = [...namesBelowDrive(target), ...rest];
  }
  return current;
}

/**
 * Judge a path as written, then where its links lead. No step opens a real state folder: naming one is refused
 * before any filesystem call, and a link is read and judged before it is followed.
 */
function resolveOutsideRealState(label: string, path: string, context: IsolationContext, mayContainState = false): string {
  assertPlainWindowsPath(label, path, context);
  assertOutsideRealState(label, path, context, mayContainState);
  assertRealStateHasNoAlias(context);
  const resolved = followLinks(label, path, context);
  assertOutsideRealState(label, resolved, context, mayContainState);
  return resolved;
}

/** A program the capture starts, resolved. One kept among a real home's state is refused. */
export function assertToolOutsideRealState(label: string, path: string, context: IsolationContext): string {
  return resolveOutsideRealState(label, path, context);
}

/** The resolved work folder, or a refusal. It must be a new, direct child of the OS temp folder. */
export function assertIsolatedWorkDir(target: string | undefined, context: IsolationContext): string {
  if (!target?.trim()) {
    throw new CaptureRefusal("--work-dir is required: name a new folder in the OS temp folder");
  }
  const resolved = resolveOutsideRealState("--work-dir", target, context);
  const tempDir = resolveOutsideRealState("the OS temp folder", context.tempDir, context, true);
  if (!samePath(win32.dirname(resolved), tempDir)) {
    throw new CaptureRefusal("--work-dir must be directly inside the OS temp folder");
  }
  if (!win32.basename(resolved).toLowerCase().startsWith(WORK_DIR_PREFIX)) {
    throw new CaptureRefusal("--work-dir must have a name that starts with " + WORK_DIR_PREFIX);
  }
  return resolved;
}

/** The resolved output folder, or a refusal. Only the fixture tree or the OS temp folder can hold it. */
export function assertIsolatedOutDir(target: string, fixturesRoot: string, context: IsolationContext): string {
  const resolved = resolveOutsideRealState("--out", target, context);
  const holds = (root: string): boolean => {
    try {
      const folder = resolveOutsideRealState("an output root", root, context, true);
      return isWithin(folder, resolved) && !samePath(folder, resolved);
    } catch (error) {
      // A checkout that cannot be checked is no place to write, and the temp folder may still be one.
      if (error instanceof CaptureRefusal) return false;
      throw error;
    }
  };
  if (![fixturesRoot, context.tempDir].some(holds)) {
    throw new CaptureRefusal("--out must be inside tests/fixtures/homes or the OS temp folder");
  }
  return resolved;
}

/** Create a folder that must not exist yet. The guard has already resolved every link above it. */
export function createOwnedFolder(label: string, path: string): void {
  mkdirSync(path);
  if (lstatSync(path).isSymbolicLink()) throw new CaptureRefusal(label + " changed while it was being created");
}

/** The work folder is deleted at the end, and must not exist before this run creates it. */
export function assertSeparateFolders(workDir: string, outDir: string): void {
  if (isWithin(workDir, outDir) || isWithin(outDir, workDir)) {
    throw new CaptureRefusal("--out and --work-dir must not contain each other");
  }
}
