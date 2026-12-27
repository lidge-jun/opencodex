import { lstatSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** The port of the user's own OpenCodex. The harness must neither listen on it nor connect to it. */
export const LIVE_PORT = 10100;

export function assertSafePort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("Refusing port " + port + ": it must be a whole number from 1 to 65535");
  }
  if (port === LIVE_PORT) throw new Error("Refusing port " + LIVE_PORT + ": it belongs to the user's own OpenCodex");
  return port;
}

/** The path without symbolic links. Parts that do not exist yet are kept as they are written. */
function canonicalPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync.native(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  // realpath also reports ENOENT for a link to a missing folder. Following it later could reach a real home.
  if (lstatSync(absolute, { throwIfNoEntry: false }) !== undefined) {
    throw new Error("Refusing " + absolute + ": it is a symbolic link to a path that does not exist");
  }
  return join(canonicalPath(dirname(absolute)), basename(absolute));
}

function isInside(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path !== "" && path.split(sep)[0] !== ".." && !isAbsolute(path);
}

/** The state folders of the user who runs the harness. HOME can be redirected, so the account's own home counts too. */
function liveStateFolders(): string[] {
  const homes = [process.env.HOME];
  try {
    homes.push(userInfo().homedir);
  } catch {
    // An account without a passwd entry has no other home.
  }
  const folders = homes.flatMap((home) => (home ? [join(home, ".opencodex"), join(home, ".codex")] : []));
  for (const folder of [process.env.OPENCODEX_HOME, process.env.CODEX_HOME]) if (folder) folders.push(folder);
  return folders;
}

/** Accepts only a folder strictly inside the system's temporary folder that does not overlap the user's own state. */
export function assertTemporaryHome(path: string): string {
  const target = canonicalPath(path);
  for (const folder of liveStateFolders()) {
    let live: string;
    try {
      live = canonicalPath(folder);
    } catch {
      live = resolve(folder);
    }
    if (target === live || isInside(live, target) || isInside(target, live)) {
      throw new Error("Refusing " + path + " as an engine home: it overlaps the user's own state in " + folder);
    }
  }
  const temporary = canonicalPath(tmpdir());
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

export function createIsolatedHomes(label: string, parent: string = tmpdir()): IsolatedHomes {
  // Checked before anything is written.
  assertTemporaryHome(join(parent, label));
  const root = realpathSync.native(mkdtempSync(join(parent, label + "-")));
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

/** The last check before a process starts: every folder it is given must be a temporary one. */
export function assertTemporaryHomes(homes: IsolatedHomes): void {
  for (const path of [homes.root, homes.home, homes.ocxHome, homes.codexHome, homes.tmp]) assertTemporaryHome(path);
}
