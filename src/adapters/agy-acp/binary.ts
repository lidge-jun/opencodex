/**
 * Locating the official Antigravity CLI and checking that it is new enough to serve ACP.
 * When PATH has no `agy`, trusted POSIX install directories are checked component-by-component.
 * Executable identity reading and identity-keyed version caching delegate to `acp-core/binary.ts`.
 */
import { accessSync, constants, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, posix } from "node:path";
import { createAcpVersionProbeCache, readAcpExecutable, type AcpExecutable } from "../acp-core/binary";

/** Includes the terminal sandbox security fix documented in the CLI 1.5.3 changelog. */
export const AGY_ACP_MIN_VERSION: readonly [number, number, number] = [1, 5, 3];
export const MAX_AGY_VERSION_OUTPUT_LENGTH = 4096;
export const AGY_BIN_ENV = "OPENCODEX_AGY_BIN";
export const AGY_INSTALL_HINT = `Install the Antigravity CLI (agy) ${AGY_ACP_MIN_VERSION.join(".")} or newer and sign in with \`agy acp --login\`, or set OPENCODEX_AGY_BIN to its absolute path.`;

export type { AcpExecutable as AgyExecutable };
export { readAcpExecutable as readAgyExecutable };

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

// Walk links in lookup order. Checking only realpath would miss directories before a link or "..".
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
      if (part === "..") { parent = posix.dirname(parent); continue; }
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

/** `agy --version` prints a single line containing the numeric version. */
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

const WINDOWS_EXECUTABLE = /\.(?:com|exe|bat|cmd)$/i;

export function isAgyExecutable(binary: string, platform: NodeJS.Platform = process.platform): boolean {
  const executable = readAcpExecutable(binary);
  if (!executable) return false;
  if (platform === "win32") return WINDOWS_EXECUTABLE.test(binary) || WINDOWS_EXECUTABLE.test(executable.path);
  try {
    accessSync(executable.path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const versionCache = createAcpVersionProbeCache<AgyVersionProbe>();

/** Probe once per executable identity; an unreadable probe is not cached so a fixed install recovers. */
export function probeAgyVersion(binary: string, run: RunVersion): Promise<AgyVersionProbe> {
  return versionCache.probe({
    binary,
    run,
    onMissing: () => ({ ok: false, reason: "unreadable" }),
    onChanged: () => ({ ok: false, reason: "unreadable" }),
    onUnreadable: () => ({ ok: false, reason: "unreadable" }),
    evaluate: output => {
      const version = parseAgyVersion(output);
      if (!version) return { verdict: { ok: false, reason: "unreadable" }, cache: false };
      const text = version.join(".");
      const verdict: AgyVersionProbe = versionAtLeast(version, AGY_ACP_MIN_VERSION)
        ? { ok: true, version: text }
        : { ok: false, reason: "too_old", version: text };
      return { verdict, cache: true };
    },
  });
}

export function clearAgyVersionCacheForTests(): void {
  versionCache.clear();
}
