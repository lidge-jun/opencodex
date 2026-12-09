import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { open, readdir as readdirAsync } from "node:fs/promises";
import { posix } from "node:path";

/** Inputs for WSL detection; every field is a test seam that defaults to this process. */
export type WslRuntimeDeps = {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform | string;
  release?: string;
  procVersion?: string | null;
  /** Raw /etc/wsl.conf content override (tests); null means "no file". */
  wslConf?: string | null;
};

function readProcVersion(): string | null {
  try {
    return readFileSync("/proc/version", "utf8");
  } catch {
    return null;
  }
}

/** True when this Linux process runs inside WSL (WSL env markers, or a Microsoft kernel string). */
export function isWslRuntime(deps: WslRuntimeDeps = {}): boolean {
  if ((deps.platform ?? process.platform) !== "linux") return false;
  const env = deps.env ?? process.env;
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  const version = `${deps.release ?? ""}\n${deps.procVersion ?? readProcVersion() ?? ""}`;
  return /microsoft|wsl/i.test(version);
}

export const DEFAULT_WSL_AUTOMOUNT_ROOT = "/mnt";

export function normalizeAutomountRoot(value: string): string {
  const trimmed = value.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

function readWslConf(): string | null {
  try {
    return readFileSync("/etc/wsl.conf", "utf8");
  } catch {
    return null;
  }
}

/**
 * Windows drive mount root inside WSL: `[automount] root` from /etc/wsl.conf,
 * default `/mnt` (https://learn.microsoft.com/en-us/windows/wsl/wsl-config).
 * Returns a path without a trailing slash (or `/` itself).
 */
export function wslAutomountRoot(deps: WslRuntimeDeps = {}): string {
  const content = deps.wslConf !== undefined ? deps.wslConf : readWslConf();
  if (!content) return DEFAULT_WSL_AUTOMOUNT_ROOT;
  let section = "";
  for (const rawLine of content.split("\n")) {
    const line = rawLine.replace(/[#;].*$/, "").trim();
    if (!line) continue;
    const sect = line.match(/^\[(.+)\]$/);
    if (sect) {
      section = sect[1]!.trim().toLowerCase();
      continue;
    }
    if (section !== "automount") continue;
    const kv = line.match(/^root\s*=\s*(.+)$/i);
    if (kv) {
      const value = kv[1]!.trim().replace(/^["']|["']$/g, "");
      if (!value.startsWith("/")) return DEFAULT_WSL_AUTOMOUNT_ROOT;
      return normalizeAutomountRoot(value);
    }
  }
  return DEFAULT_WSL_AUTOMOUNT_ROOT;
}

/** "listed": some readable `.wslconfig` lets Linux bind this port beside Windows; "unknown": could not tell. */
export type WslIgnoredPortsState = "clear" | "listed" | "unknown";

export type WslIgnoredPortsDeps = WslRuntimeDeps & {
  readdir?: (path: string) => Promise<string[]>;
  /** Raw bytes of one `.wslconfig`; `track` receives a close hook the budget timer can call. */
  readFile?: (path: string, track: (close: () => void) => void) => Promise<Uint8Array>;
};

/** A real `.wslconfig` is a few lines; anything larger is not inspected. */
const WSLCONFIG_MAX_BYTES = 64 * 1024;

async function readSmallFile(path: string, track: (close: () => void) => void): Promise<Uint8Array> {
  const handle = await open(path, "r");
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    void handle.close().catch(() => undefined);
  };
  // A stalled DrvFS read must not pin the descriptor after the budget expires.
  track(close);
  try {
    const buffer = Buffer.alloc(WSLCONFIG_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > WSLCONFIG_MAX_BYTES) throw Object.assign(new Error(".wslconfig is too large"), { code: "EFBIG" });
    return buffer.subarray(0, bytesRead);
  } finally {
    close();
  }
}

/**
 * Text of a `.wslconfig` as WSL reads it: UTF-8 (an optional UTF-8 BOM is dropped), or UTF-16LE when
 * the file starts with its BOM, which the Windows reader honours. Anything else WSL might accept but
 * this cannot decode with certainty (UTF-16BE, a NUL byte, invalid UTF-8) is undefined.
 */
export function decodeWslconfig(bytes: Uint8Array): string | undefined {
  try {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      if (bytes.length % 2 !== 0) return undefined;
      const text = new TextDecoder("utf-16le", { fatal: true, ignoreBOM: false }).decode(bytes);
      return text.includes("\0") ? undefined : text;
    }
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return undefined;
    if (bytes.includes(0)) return undefined;
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return undefined;
  }
}

/** Classify one `.wslconfig`: any `ignoredPorts` entry naming the port, or one that does not parse, is not clear. */
export function wslconfigIgnoredPortsState(content: string, port: number): WslIgnoredPortsState {
  let state: WslIgnoredPortsState = "clear";
  for (const rawLine of content.split(/\r?\n/)) {
    const kv = rawLine.replace(/[#;].*$/, "").trim().match(/^ignoredports\s*=\s*(.*)$/i);
    if (!kv) continue;
    for (const token of kv[1]!.trim().replace(/^["']|["']$/g, "").split(",")) {
      const value = token.trim();
      if (value === "") continue;
      if (!/^\d{1,5}$/.test(value)) state = "unknown";
      else if (Number(value) === port) return "listed";
    }
  }
  return state;
}

/**
 * Whether `[experimental] ignoredPorts` in a Windows user's `.wslconfig` can let a Linux bind on this
 * port succeed while a Windows process holds it (#9416). WSL applies the `.wslconfig` of the Windows
 * user who started it. Every `.wslconfig` under the C: drive's Users folder (and `USERPROFILE` when
 * it maps there) is checked. A missing file is clear. A permission error on another profile is
 * clear, so a locked neighbour does not disable the proof, but on the `USERPROFILE` profile it is
 * "unknown": DrvFS mode bits can deny this process while WSL's service still reads the file. An
 * unreadable Users folder, a value or encoding that does not parse, an oversized file, or I/O that
 * does not finish within `budgetMs` (DrvFS can stall) is "unknown", which callers treat as not clear.
 * The file is the configured state; WSL applies it when its VM starts, so an edit made since then,
 * and a launching profile outside `c/Users` that `USERPROFILE` does not name, are residuals.
 */
export async function wslIgnoredPortsState(
  port: number,
  budgetMs: number,
  deps: WslIgnoredPortsDeps = {},
): Promise<WslIgnoredPortsState> {
  if (!(budgetMs > 0)) return "unknown";
  const closers: Array<() => void> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<WslIgnoredPortsState>(resolve => {
    timer = setTimeout(() => {
      for (const close of closers) close();
      resolve("unknown");
    }, budgetMs);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    return await Promise.race([
      inspectIgnoredPorts(port, deps, close => { closers.push(close); }).catch((): WslIgnoredPortsState => "unknown"),
      expired,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function inspectIgnoredPorts(
  port: number,
  deps: WslIgnoredPortsDeps,
  track: (close: () => void) => void,
): Promise<WslIgnoredPortsState> {
  const readdir = deps.readdir ?? ((path: string) => readdirAsync(path));
  const read = deps.readFile ?? readSmallFile;
  const root = wslAutomountRoot(deps);
  const usersRoot = posix.join(root, "c", "Users");
  let entries: string[];
  try {
    entries = await readdir(usersRoot);
  } catch {
    return "unknown";
  }
  const profiles = new Set(entries.map(entry => posix.join(usersRoot, entry)));
  const profile = (deps.env ?? process.env).USERPROFILE?.replaceAll("\\", "/").match(/^([A-Za-z]):\/Users\/([^/]+)$/);
  const ownProfile = profile ? posix.join(root, profile[1]!.toLowerCase(), "Users", profile[2]!) : undefined;
  if (ownProfile) profiles.add(ownProfile);
  const states = await Promise.all([...profiles].map(async (dir): Promise<WslIgnoredPortsState> => {
    try {
      const text = decodeWslconfig(await read(posix.join(dir, ".wslconfig"), track));
      return text === undefined ? "unknown" : wslconfigIgnoredPortsState(text, port);
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") return "clear";
      // A denied neighbour is not applied; a denied launching profile may still be applied by WSL.
      if ((code === "EACCES" || code === "EPERM") && dir !== ownProfile) return "clear";
      return "unknown";
    }
  }));
  return states.includes("listed") ? "listed" : states.includes("unknown") ? "unknown" : "clear";
}

/** Runs `wslinfo --networking-mode` and resolves its stdout; rejects with the spawn or exit error. */
export type WslinfoRunner = (timeoutMs: number) => Promise<string>;

const WSLINFO_TIMEOUT_MS = 2_000;
let conclusive: { mode: string | undefined } | undefined;
let pending: Promise<string | undefined> | undefined;

function runWslinfo(timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("wslinfo", ["--networking-mode"], { timeout: timeoutMs, windowsHide: true, encoding: "utf8", maxBuffer: 4096 },
      (error, stdout) => { if (error) reject(error); else resolve(stdout); });
  });
}

/**
 * WSL's networking mode as `wslinfo` prints it ("nat", "mirrored", ...), lower-cased, or undefined
 * when it cannot be read. Concurrent callers share one lookup; each waits at most its own budget and
 * reads an unfinished lookup as undefined. Only a conclusive answer is cached: the printed mode, or a
 * missing `wslinfo` (an older WSL with no mode to read). A timeout or any other failure is not cached,
 * so a later call with budget left asks again.
 */
export async function wslNetworkingMode(budgetMs: number, run: WslinfoRunner = runWslinfo): Promise<string | undefined> {
  if (conclusive) return conclusive.mode;
  if (!(budgetMs > 0)) return undefined;
  if (!pending) {
    const lookup = run(WSLINFO_TIMEOUT_MS).then(
      stdout => {
        const mode = stdout.trim().toLowerCase();
        // Only a well-formed mode is conclusive; empty or garbled output is asked again next time.
        if (!/^[a-z0-9-]{1,32}$/.test(mode)) return undefined;
        conclusive = { mode };
        return mode;
      },
      (error: unknown) => {
        if ((error as { code?: unknown } | null)?.code === "ENOENT") conclusive = { mode: undefined };
        return undefined;
      },
    ).finally(() => {
      if (pending === lookup) pending = undefined;
    });
    pending = lookup;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<undefined>(resolve => {
    timer = setTimeout(() => resolve(undefined), budgetMs);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    return await Promise.race([pending, budget]);
  } finally {
    clearTimeout(timer);
  }
}

export function resetWslNetworkingModeForTests(): void {
  conclusive = undefined;
  pending = undefined;
}
