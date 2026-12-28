/**
 * Locating the official Antigravity CLI and checking that it is new enough to serve ACP.
 *
 * The version probe runs `agy --version` with no shell, a scoped environment, a private working
 * directory, bounded output and a timeout. A verdict is cached against the real path and file
 * identity, so a replaced or modified binary must be probed again. It never runs for a turn
 * the policy gate already refused.
 *
 * A Desktop app launched from the macOS GUI hands the proxy a minimal PATH
 * (`/usr/bin:/bin:/usr/sbin:/sbin`), so a CLI installed in `~/.local/bin` or by Homebrew is
 * invisible to a PATH lookup (issue 9731). When PATH has no `agy`, the usual POSIX install
 * directories are tried; automatic selection requires a trusted path to an executable file.
 */
import { accessSync, constants, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, posix } from "node:path";

/** Includes the terminal sandbox security fix documented in the CLI 1.5.3 changelog. */
export const AGY_ACP_MIN_VERSION: readonly [number, number, number] = [1, 5, 3];
export const MAX_AGY_VERSION_OUTPUT_LENGTH = 4096;
export const AGY_BIN_ENV = "OPENCODEX_AGY_BIN";
export const AGY_INSTALL_HINT = `Install the Antigravity CLI (agy) ${AGY_ACP_MIN_VERSION.join(".")} or newer and sign in with \`agy acp --login\`, or set OPENCODEX_AGY_BIN to its absolute path.`;

/** POSIX install locations tried after PATH, in order. Windows installs are found on PATH only. */
export function agyInstallCandidates(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string[] {
  if (platform === "win32") return [];
  const envHome = env.HOME?.trim();
  const home = envHome && posix.isAbsolute(envHome) ? envHome : homedir();
  const candidates = ["/usr/local/bin/agy", "/opt/homebrew/bin/agy"];
  return posix.isAbsolute(home) ? [posix.join(home, ".local", "bin", "agy"), ...candidates] : candidates;
}

interface InstallFilesystem {
  uid(): number | undefined;
  inspect(path: string): Pick<import("node:fs").Stats, "uid" | "mode" | "isSymbolicLink" | "isDirectory" | "isFile">;
  link(path: string): string;
  executable(path: string, resolved: string): boolean;
}

const localInstallFilesystem: InstallFilesystem = {
  uid: () => process.geteuid?.(),
  inspect: path => lstatSync(path),
  link: path => readlinkSync(path),
  executable(path, resolved) {
    accessSync(path, constants.X_OK);
    return realpathSync.native(path) === resolved;
  },
};

// Walk links in lookup order. Checking only realpath would miss directories before a link
// or a "..". Symlink mode bits are immaterial, but the link owner and parent must be trusted.
function trustedInstall(path: string, fs: InstallFilesystem): boolean {
  try {
    const uid = fs.uid();
    if (uid === undefined) return false;
    const pending = path.split("/").reverse();
    let parent = "/";
    let links = 0;
    for (let steps = 0; steps < 256 && pending.length; steps++) {
      const part = pending.pop()!;
      if (part === "." || (part === "" && steps > 0)) continue;
      if (part === "..") {
        parent = posix.dirname(parent);
        continue;
      }
      const current = posix.join(parent, part);
      const stat = fs.inspect(current);
      if (stat.uid !== 0 && stat.uid !== uid) return false;
      if (stat.isSymbolicLink()) {
        if (++links > 40) return false;
        const target = fs.link(current);
        if (target.startsWith("/")) parent = "/";
        pending.push(...target.split("/").reverse());
        continue;
      }
      if (stat.mode & 0o022) return false;
      if (!pending.length) return stat.isFile() && fs.executable(path, current);
      if (!stat.isDirectory()) return false;
      parent = current;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * The configured absolute override, else `agy` on PATH, else the first trusted executable install
 * candidate; undefined when none resolves. A set override is never replaced by discovery.
 */
export function resolveAgyBinary(
  env: NodeJS.ProcessEnv = process.env,
  which: (name: string) => string | null = name => Bun.which(name),
  platform: NodeJS.Platform = process.platform,
  fs: InstallFilesystem = localInstallFilesystem,
): string | undefined {
  const override = env[AGY_BIN_ENV]?.trim();
  if (override) return isAbsolute(override) ? override : undefined;
  return which("agy") ?? agyInstallCandidates(env, platform).find(path => trustedInstall(path, fs));
}

/** agy --version prints a single line containing the numeric version. */
export function parseAgyVersion(output: string): [number, number, number] | undefined {
  if (output.length > MAX_AGY_VERSION_OUTPUT_LENGTH) return undefined;
  const match = /^(?:v|agy_acp_server_)?(\d{1,4})\.(\d{1,4})\.(\d{1,4})(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(output.trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

export function versionAtLeast(found: readonly number[], min: readonly number[]): boolean {
  for (let i = 0; i < 3; i++) {
    if ((found[i] ?? 0) !== (min[i] ?? 0)) return (found[i] ?? 0) > (min[i] ?? 0);
  }
  return true;
}

export type AgyVersionProbe =
  | { ok: true; version: string }
  | { ok: false; reason: "too_old"; version: string }
  | { ok: false; reason: "unreadable" };

export type RunVersion = (binary: string) => Promise<string | undefined>;

export interface AgyExecutable { path: string; identity: string }

const cache = new Map<string, { identity: string; verdict: AgyVersionProbe }>();

export function readAgyExecutable(binary: string): AgyExecutable | undefined {
  try {
    const path = realpathSync(binary);
    const stat = statSync(path, { bigint: true });
    if (!stat.isFile()) return undefined;
    return { path, identity: [path, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("\0") };
  } catch {
    return undefined;
  }
}

/**
 * What a Windows terminal can start, batch shims included. Windows has no execute bit, so X_OK
 * passes for every file there. A link counts by its own name or by the name of its target.
 */
const WINDOWS_EXECUTABLE = /\.(?:com|exe|bat|cmd)$/i;

export function isAgyExecutable(binary: string, platform: NodeJS.Platform = process.platform): boolean {
  const executable = readAgyExecutable(binary);
  if (!executable) return false;
  if (platform === "win32") return WINDOWS_EXECUTABLE.test(binary) || WINDOWS_EXECUTABLE.test(executable.path);
  try {
    accessSync(executable.path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Probe once per executable identity; an unreadable probe is not cached so a fixed install recovers. */
export async function probeAgyVersion(binary: string, run: RunVersion): Promise<AgyVersionProbe> {
  const executable = readAgyExecutable(binary);
  if (!executable) return { ok: false, reason: "unreadable" };
  const cached = cache.get(executable.path);
  if (cached?.identity === executable.identity) return cached.verdict;
  const output = await run(executable.path);
  if (readAgyExecutable(binary)?.identity !== executable.identity) return { ok: false, reason: "unreadable" };
  const version = output === undefined ? undefined : parseAgyVersion(output);
  if (!version) return { ok: false, reason: "unreadable" };
  const text = version.join(".");
  const result: AgyVersionProbe = versionAtLeast(version, AGY_ACP_MIN_VERSION) ? { ok: true, version: text } : { ok: false, reason: "too_old", version: text };
  cache.set(executable.path, { identity: executable.identity, verdict: result });
  return result;
}

export function clearAgyVersionCacheForTests(): void {
  cache.clear();
}
