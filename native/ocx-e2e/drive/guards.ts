import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readlinkSync, realpathSync, rmSync, type Stats, symlinkSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

/** The port of the user's own OpenCodex. The harness must neither listen on it nor connect to it. */
export const LIVE_PORT = 10100;

export function assertSafePort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("Refusing port " + port + ": it must be a whole number from 1 to 65535");
  }
  if (port === LIVE_PORT) throw new Error("Refusing port " + LIVE_PORT + ": it belongs to the user's own OpenCodex");
  return port;
}

const SEPARATORS = process.platform === "win32" ? /[\\/]/ : /\//;
/** Linux gives up after this many links, too. */
const MAX_LINKS = 40;

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    // ENOTDIR: a part before it is a file, so nothing can be there.
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
    throw error;
  }
}

/**
 * Follows every symbolic link in the order in which the kernel does. ".." after a link leads to the parent of
 * the link's target, so a path must not be shortened as text before. Parts that do not exist are kept as written.
 */
function followLinks(path: string): { target: string; dangling: boolean } {
  const parts = (text: string) => text.split(SEPARATORS).filter((part) => part !== "" && part !== ".");
  const absolute = isAbsolute(path) ? path : process.cwd() + sep + path;
  let target = parse(absolute).root;
  let pending = parts(absolute.slice(target.length));
  /** How many of the last pending parts come from the path itself. Those before them come from a link. */
  let own = pending.length;
  let links = 0;
  let dangling = false;
  while (pending.length > 0) {
    const fromLink = pending.length > own;
    const part = pending.shift()!;
    if (!fromLink) own -= 1;
    if (part === "..") {
      target = dirname(target);
      continue;
    }
    const next = join(target, part);
    const entry = lstatOrNull(next);
    if (entry?.isSymbolicLink()) {
      if (++links > MAX_LINKS) throw new Error("Too many symbolic links in " + path);
      const destination = readlinkSync(next);
      const { root } = parse(destination);
      if (isAbsolute(destination)) target = root;
      pending = [...parts(destination.slice(root.length)), ...pending];
      continue;
    }
    if (entry === null && fromLink) dangling = true;
    target = next;
  }
  return { target, dangling };
}

/** The spelling that the file system uses, which matters where upper and lower case are the same. Expects a path without links. */
function storedSpelling(path: string): string {
  if (lstatOrNull(path) !== null) return realpathSync.native(path);
  return join(storedSpelling(dirname(path)), basename(path));
}

function isInside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path !== "" && path.split(sep)[0] !== ".." && !isAbsolute(path);
}

/** What the engines may make of a path in a variable. JavaScript trims U+FEFF and not U+0085, Rust the other way round. */
function trimmedSpellings(value: string): string[] {
  return [value, value.trim(), value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "")].filter((text) => text !== "");
}

/**
 * The usual state folders of the user who runs the harness. This list cannot be complete, because settings can
 * put state anywhere. It keeps the harness from creating its folders in there. That no process gets a folder of
 * the user is up to assertTemporaryHomes(), which accepts only folders that this run created.
 * Each folder is listed in every spelling that a program may read it in.
 */
function liveStateFolders(): string[] {
  // HOME can be redirected, so the account's own home counts too. homedir() is the HOME that Bun found at its start.
  const homes = [...trimmedSpellings(process.env.HOME ?? ""), homedir()];
  try {
    homes.push(userInfo().homedir);
  } catch {
    // An account without a passwd entry has no other home.
  }
  // The last one is the default of the Rust engine.
  const folders = homes.flatMap((home) => [".opencodex", ".codex", ".opencodex-rust-m1"].map((name) => home + sep + name));
  for (const value of [process.env.OPENCODEX_HOME, process.env.CODEX_HOME]) {
    for (const text of trimmedSpellings(value ?? "")) {
      folders.push(text);
      // OpenCodex accepts both separators here, on every system.
      if (text === "~" || text.startsWith("~/") || text.startsWith("~\\")) folders.push(...homes.map((home) => home + sep + text.slice(2)));
    }
  }
  // OpenCodex shortens ".." as text, other programs leave it to the kernel. After a link the two lead to different folders.
  return [...new Set(folders.flatMap((folder) => [folder, resolve(folder)]))];
}

/** Where the user's own state is: the folder as it is named, and the place it leads to when it is a link. */
function livePlaces(folder: string): string[] {
  const stored = (path: string) => storedSpelling(followLinks(path).target);
  return [join(stored(dirname(folder)), basename(folder)), stored(folder)];
}

/**
 * Accepts only a folder strictly inside the system's temporary folder that does not overlap the user's own state.
 * Returns the path without links. Use that one, because the path as it was given can lead elsewhere later.
 */
export function assertTemporaryHome(path: string): string {
  // The process that gets the path can have another working folder.
  if (!isAbsolute(path)) throw new Error("Refusing " + path + " as an engine home: it is not an absolute path");
  const followed = followLinks(path);
  if (followed.dangling) throw new Error("Refusing " + path + ": it contains a symbolic link to a path that does not exist");
  const target = storedSpelling(followed.target);
  // The engines trim OPENCODEX_HOME and CODEX_HOME, so they would use another folder. Rust also trims U+0085.
  if (/[\s\u0085]$/.test(target)) throw new Error("Refusing " + JSON.stringify(path) + " as an engine home: it ends in white space");
  for (const folder of liveStateFolders()) {
    let places: string[];
    try {
      places = livePlaces(folder);
    } catch (error) {
      throw new Error("Refusing " + path + " as an engine home: cannot tell where the user's own state in " + folder + " is", { cause: error });
    }
    if (places.some((live) => target === live || isInside(live, target) || isInside(target, live))) {
      throw new Error("Refusing " + path + " as an engine home: it overlaps the user's own state in " + folder);
    }
  }
  const temporary = storedSpelling(followLinks(tmpdir()).target);
  if (!isInside(temporary, target)) {
    throw new Error("Refusing " + path + " as an engine home: it is not inside the temporary folder " + temporary);
  }
  return target;
}

export interface IsolatedHomes {
  /** Holds everything below. Remove it when the process tree is gone. */
  root: string;
  home: string;
  ocxHome: string;
  /** Not created, as on a computer without Codex. */
  codexHome: string;
  tmp: string;
  bin: string;
}

interface CreatedFolder {
  dev: bigint;
  ino: bigint;
  /** Keeps the folder open, because the kernel gives the number of a removed folder to the next one. Windows cannot open folders. */
  handle: number | null;
}

/** Every folder that createTemporaryFolder() made. They were empty and new, so none can hold the user's state. */
const createdFolders = new Map<string, CreatedFolder>();

/** "replaced" also means that this run never created a folder at that path. */
function stateOfCreated(path: string): "created" | "replaced" | "missing" {
  const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (entry === undefined) return "missing";
  const created = createdFolders.get(path);
  return created?.dev === entry.dev && created.ino === entry.ino ? "created" : "replaced";
}

/** Creates a new folder and returns its path without links. */
export function createTemporaryFolder(label: string, parent: string = tmpdir()): string {
  // Checked before anything is written.
  assertTemporaryHome(join(parent, label));
  const folder = realpathSync.native(mkdtempSync(join(parent, label + "-")));
  const { dev, ino } = lstatSync(folder, { bigint: true });
  createdFolders.set(folder, { dev, ino, handle: process.platform === "win32" ? null : openSync(folder, "r") });
  return folder;
}

/** Removes a folder that createTemporaryFolder() made, and nothing that took its place. It may be gone already. */
export function removeTemporaryFolder(folder: string): void {
  if (stateOfCreated(folder) === "replaced") throw new Error("Refusing to remove " + folder + ": this run did not create it");
  rmSync(folder, { recursive: true, force: true });
  const handle = createdFolders.get(folder)?.handle ?? null;
  if (handle !== null) closeSync(handle);
  createdFolders.delete(folder);
}

export function createIsolatedHomes(label: string, parent?: string): IsolatedHomes {
  const root = createTemporaryFolder(label, parent);
  const homes: IsolatedHomes = {
    root,
    home: join(root, "home"),
    ocxHome: join(root, "ocx-home"),
    codexHome: join(root, "codex-home"),
    tmp: join(root, "tmp"),
    bin: join(root, "bin"),
  };
  for (const path of [homes.home, homes.ocxHome, homes.tmp, homes.bin]) mkdirSync(path, { mode: 0o700 });
  // Bun's own folder can also hold globally installed tools, so PATH gets a link to Bun alone.
  symlinkSync(process.execPath, join(homes.bin, "bun"));
  return homes;
}

/**
 * The whole environment of a spawned process. Nothing is copied from the harness, so a secret in the
 * parent's environment cannot get in. `extra` adds variables but cannot replace the ones that isolate.
 */
export function buildIsolatedEnv(homes: IsolatedHomes, extra: Record<string, string> = {}): Record<string, string> {
  const base: Record<string, string> = {
    HOME: homes.home,
    OPENCODEX_HOME: homes.ocxHome,
    CODEX_HOME: homes.codexHome,
    TMPDIR: homes.tmp,
    PATH: [homes.bin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    LANG: "C.UTF-8",
    // Usage day windows follow the local zone in TypeScript and UTC in Rust.
    TZ: "UTC",
    NO_COLOR: "1",
    OCX_TELEMETRY: "0",
    // Bun must not write its cache into the homes while they are removed. A new home has no cache to use.
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
  };
  for (const name of Object.keys(extra)) {
    if (Object.hasOwn(base, name)) throw new Error("The harness sets " + name + " itself, so it cannot be overridden");
  }
  return { ...base, ...extra };
}

/**
 * The last check before a process starts: the root is a folder that this run created, and the others are inside
 * it. Returns the folders with the paths that were checked.
 */
export function assertTemporaryHomes(homes: IsolatedHomes): IsolatedHomes {
  const checked: IsolatedHomes = {
    root: assertTemporaryHome(homes.root),
    home: assertTemporaryHome(homes.home),
    ocxHome: assertTemporaryHome(homes.ocxHome),
    codexHome: assertTemporaryHome(homes.codexHome),
    tmp: assertTemporaryHome(homes.tmp),
    bin: assertTemporaryHome(homes.bin),
  };
  const { root, ...inside } = checked;
  const foreign = stateOfCreated(root) === "created" ? Object.values(inside).find((folder) => !isInside(root, folder)) : root;
  if (foreign !== undefined) throw new Error("Refusing " + foreign + " as an engine home: this run did not create it");
  return checked;
}
