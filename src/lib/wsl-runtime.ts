import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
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
  readdirSync?: (path: string) => string[];
  readFileSync?: (path: string) => string;
};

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
 * user who started it, and processes inside WSL act as that user, so that file is readable. Every
 * readable `.wslconfig` under the C: drive's Users folder (and `USERPROFILE` when it maps there) is
 * checked; a profile this user cannot read is another user's, which WSL does not apply. An unreadable
 * Users folder or a value that does not parse is "unknown", which callers treat as not clear.
 */
export function wslIgnoredPortsState(port: number, deps: WslIgnoredPortsDeps = {}): WslIgnoredPortsState {
  const readdir = deps.readdirSync ?? ((path: string) => readdirSync(path));
  const read = deps.readFileSync ?? ((path: string) => readFileSync(path, "utf8"));
  const root = wslAutomountRoot(deps);
  const usersRoot = posix.join(root, "c", "Users");
  let entries: string[];
  try {
    entries = readdir(usersRoot);
  } catch {
    return "unknown";
  }
  const profiles = new Set(entries.map(entry => posix.join(usersRoot, entry)));
  const profile = (deps.env ?? process.env).USERPROFILE?.replaceAll("\\", "/").match(/^([A-Za-z]):\/Users\/([^/]+)$/);
  if (profile) profiles.add(posix.join(root, profile[1]!.toLowerCase(), "Users", profile[2]!));
  let state: WslIgnoredPortsState = "clear";
  for (const dir of profiles) {
    let content: string;
    try {
      content = read(posix.join(dir, ".wslconfig"));
    } catch (error) {
      // Missing, not a profile folder, or another user's profile: WSL does not apply it.
      const code = (error as { code?: unknown } | null)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EACCES" && code !== "EPERM") state = "unknown";
      continue;
    }
    const found = wslconfigIgnoredPortsState(content, port);
    if (found === "listed") return "listed";
    if (found === "unknown") state = "unknown";
  }
  return state;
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
