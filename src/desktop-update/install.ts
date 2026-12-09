/**
 * Recognizing an OpenCodex Desktop installation from its bundled `ocx` (#8246).
 *
 * Windows: the MSI installs `opencodex-desktop.exe` and its sidecar `ocx.exe` side by side.
 * macOS: the bundle holds `Contents/MacOS/ocx` beside `opencodex-desktop`. Linux: the `open-codex`
 * Debian package installs `/usr/bin/ocx`; an AppImage is recognized only to say it is not updated
 * here. The headless updater applies only when this CLI is that compiled sidecar.
 */
import { win32 } from "node:path";
import { existsSync, realpathSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { isStandaloneBinary } from "../lib/standalone";
import type { VersionSkew } from "../cli/version-skew";
import { debPackageOwning } from "../update/deb-ownership";
import { macDesktopInstall, type BundleInfo, type MacDesktopInstall } from "./macos";
import { DEB_DESKTOP, DEB_OCX, DEB_PACKAGE, type DebDesktopInstall } from "./linux";

export interface WindowsDesktopInstall {
  dir: string;
  ocxExe: string;
  desktopExe: string;
}

export interface DesktopInstallProbe {
  platform?: NodeJS.Platform;
  execPath?: string;
  standalone?: boolean;
  exists?: (path: string) => boolean;
}

export function windowsDesktopInstall(probe: DesktopInstallProbe = {}): WindowsDesktopInstall | null {
  if ((probe.platform ?? process.platform) !== "win32") return null;
  if (!(probe.standalone ?? isStandaloneBinary())) return null;
  const execPath = probe.execPath ?? process.execPath;
  if (win32.basename(execPath).toLowerCase() !== "ocx.exe" || !/^[A-Za-z]:[\\/]/.test(execPath)) return null;
  const dir = win32.dirname(execPath.replaceAll("/", "\\"));
  const desktopExe = win32.join(dir, "opencodex-desktop.exe");
  if (!(probe.exists ?? existsSync)(desktopExe)) return null;
  return { dir, ocxExe: win32.join(dir, "ocx.exe"), desktopExe };
}

export type HeadlessInstall =
  | (WindowsDesktopInstall & { platform: "windows"; kind: "msi" })
  | MacDesktopInstall
  | DebDesktopInstall;

export type DetectedInstall =
  | HeadlessInstall
  | { platform: "linux"; kind: "appimage"; appImage: string }
  | null;

/** The installed `ocx` of any installation kind. */
export function installOcx(install: WindowsDesktopInstall | HeadlessInstall): string {
  return "ocxExe" in install ? install.ocxExe : install.ocx;
}

/** The command that finishes an installed update by replacing the runtime that still serves. */
export function desktopUpdateCommand(install: WindowsDesktopInstall | HeadlessInstall): string {
  return `"${installOcx(install)}" update --desktop`;
}

/** Info.plist identity of a bundle through the system plist tool; null when unreadable. */
export function readBundleInfo(appPath: string): BundleInfo | null {
  const result = spawnSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", `${appPath}/Contents/Info.plist`], {
    encoding: "utf8", timeout: 10_000, shell: false, maxBuffer: 1024 * 1024, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
  });
  if (result.error || result.status !== 0) return null;
  try {
    const plist = JSON.parse(result.stdout) as Record<string, unknown>;
    const text = (key: string) => (typeof plist[key] === "string" ? plist[key] as string : null);
    return { id: text("CFBundleIdentifier"), version: text("CFBundleShortVersionString"), executable: text("CFBundleExecutable") };
  } catch { return null; }
}

/** `ii` and the version of the Desktop package, read through the trusted dpkg-query; null otherwise. */
export function installedDebVersion(): string | null {
  const result = spawnSync("/usr/bin/dpkg-query", ["-W", "-f", "${db:Status-Abbrev}|${Architecture}|${Version}", DEB_PACKAGE], {
    encoding: "utf8", timeout: 2_000, shell: false, maxBuffer: 64 * 1024, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
  });
  if (result.error || result.status !== 0) return null;
  const [status, arch, version] = result.stdout.split("|");
  return status?.trimEnd() === "ii" && arch === "amd64" && version ? version.trim() : null;
}

export interface DetectProbe extends DesktopInstallProbe {
  arch?: string;
  env?: Record<string, string | undefined>;
  realpath?: (path: string) => string;
  bundleInfo?: (appPath: string) => BundleInfo | null;
  debOwner?: (path: string) => string | null;
  debVersion?: () => string | null;
}

/** The Desktop installation this compiled `ocx` belongs to, on any platform; null when none. */
export function detectDesktopInstall(probe: DetectProbe = {}): DetectedInstall {
  const platform = probe.platform ?? process.platform;
  const standalone = probe.standalone ?? isStandaloneBinary();
  const execPath = probe.execPath ?? process.execPath;
  const exists = probe.exists ?? existsSync;
  const realpath = probe.realpath ?? ((path: string) => realpathSync.native(path));
  if (platform === "win32") {
    const windows = windowsDesktopInstall({ platform, standalone, execPath, exists });
    return windows ? { ...windows, platform: "windows", kind: "msi" } : null;
  }
  if (platform === "darwin") {
    return macDesktopInstall({ platform, standalone, execPath }, { realpath, exists, bundleInfo: probe.bundleInfo ?? readBundleInfo });
  }
  if (platform !== "linux" || !standalone) return null;
  const env = probe.env ?? process.env;
  const appImage = env.APPIMAGE;
  const appDir = env.APPDIR;
  if (appImage && appDir && appImage.startsWith("/") && execPath.startsWith(`${appDir.replace(/\/+$/, "")}/`)) {
    return { platform: "linux", kind: "appimage", appImage };
  }
  let resolved: string;
  try { resolved = realpath(execPath); } catch { return null; }
  if (resolved !== DEB_OCX || !exists(DEB_DESKTOP) || (probe.arch ?? process.arch) !== "x64") return null;
  if ((probe.debOwner ?? debPackageOwning)(DEB_OCX) !== DEB_PACKAGE) return null;
  const installedVersion = (probe.debVersion ?? installedDebVersion)();
  return installedVersion ? { platform: "linux", kind: "deb", ocx: DEB_OCX, desktopExe: DEB_DESKTOP, installedVersion } : null;
}

/**
 * On a Desktop installation, a CLI newer than the serving proxy means the MSI installed an update
 * the running runtime has not picked up. Say so, with the command that completes it, only for a
 * proxy this home's runtime record attests: the command never replaces any other.
 */
export function withDesktopSkewAdvice(skew: VersionSkew, install: WindowsDesktopInstall | null, liveSource: string | undefined): VersionSkew {
  if (!install || liveSource !== "runtime" || skew.relation !== "cli-newer" || !skew.proxyVersion) return skew;
  return {
    ...skew,
    warning: `OpenCodex Desktop ${skew.cliVersion} is installed, but the running proxy still serves ${skew.proxyVersion}. `
      + `Replace it with: ${desktopUpdateCommand(install)} (or quit and reopen OpenCodex Desktop).`,
  };
}
