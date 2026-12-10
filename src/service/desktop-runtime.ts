/**
 * Which runtime a Windows background service runs when OpenCodex Desktop is installed (#8938).
 *
 * The service wrapper bakes one executable. Baked from the npm package, a Desktop MSI update never
 * reaches it, so the app and the service drift apart. When a usable Desktop installation is
 * present, a scheduler service installed or refreshed from an npm/source CLI runs the Desktop's
 * own ocx.exe instead, so the Desktop updater updates what the service runs. Only a Desktop whose
 * bundled CLI lists service.desktop-runtime/1 is used: that build's updater stops and resumes
 * such a service around its installer. Everything else keeps the package runtime exactly as before.
 *
 * Nothing here can be nominated by an environment variable or a project file. The location comes
 * from the installer's InstallDir value. Standard users may use HKLM then HKCU. Accounts with a
 * full or linked administrator token, and callers of unknown privilege, require a machine-owned
 * HKLM installation. The executable runs only after path and ACL checks, without a visible window
 * or shell and with a short timeout.
 */
import { spawnSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { win32 } from "node:path";
import { durableBunRuntime, machineDesktopRuntimePath, type DurableBunRuntime } from "../lib/bun-runtime";
import { packageVersion } from "../lib/package-version";
import { isStandaloneBinary } from "../lib/standalone";
import { isTestHomeGuardArmed } from "../lib/test-home-guard";
import { isOrdinaryUnelevatedWindowsUser, resolveTrustedWindowsPowerShellExe } from "../lib/windows-elevation";
import { verifyWindowsEntriesAcl, WINDOWS_OWNER_ACL_TIMEOUT_MS, type WindowsAclEntry } from "../lib/windows-owner-acl";
import { windowsDesktopInstall, type WindowsDesktopInstall } from "../desktop-update/install";
import { readServiceInstallState, type ServiceInstallState } from "./state";

/** Listed by a Desktop build whose updater stops and resumes a service running its ocx.exe. */
export const DESKTOP_SERVICE_RUNTIME_CONTRACT = "service.desktop-runtime/1";
/** Keeps this installation's runtime for the service (also the Desktop CLI handoff opt-out). */
export const DESKTOP_RUNTIME_OPT_OUT_ENV = "OCX_NO_DESKTOP_HANDOFF";
export const DESKTOP_RUNTIME_PROBE_TIMEOUT_MS = 5_000;
const INSTALL_KEY = "Software\\opencodex\\OpenCodex";

export type DesktopRuntimeBackend = "scheduler" | "native";

/** A Desktop selection carries a package fallback only for a confirmed standard user. */
export interface DesktopServiceRuntime extends DurableBunRuntime {
  source: "standalone";
  desktop: { dir: string; version: string };
}

export function isDesktopServiceRuntime(runtime: DurableBunRuntime): runtime is DesktopServiceRuntime {
  const candidate = runtime as Partial<DesktopServiceRuntime>;
  return runtime.source === "standalone" && !!candidate.desktop
    && (!!candidate.fallback || runtime[machineDesktopRuntimePath] === runtime.path);
}

export interface InstallDirReading {
  root: "HKCU" | "HKLM";
  value: string | null;
  error?: string;
}

interface StatLike { isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }

export interface DesktopRuntimeDeps {
  platform?: NodeJS.Platform;
  standalone?: boolean;
  env?: Record<string, string | undefined>;
  /** The test preload is armed: discovery needs an injected reader, never this machine's registry. */
  testGuardArmed?: boolean;
  durable?: () => DurableBunRuntime;
  ordinaryUser?: () => boolean;
  readInstallDirs?: (includeCurrentUser: boolean) => InstallDirReading[];
  lstat?: (path: string) => StatLike;
  realpath?: (path: string) => string;
  aclTrusted?: (entries: WindowsAclEntry[]) => boolean;
  run?: (file: string, args: string[]) => { status: number | null; stdout: string; timedOut: boolean };
  log?: (line: string) => void;
  /** For a compiled CLI: the Desktop installation it belongs to, the recorded service, its version. */
  desktopInstall?: () => WindowsDesktopInstall | null;
  readState?: () => ServiceInstallState | null;
  version?: () => string;
}

// Constant script; the hive names and values travel back as data. Values are base64 UTF-8 so a
// non-ASCII folder survives the console code page.
function registryScript(includeCurrentUser: boolean): string {
  const hives = includeCurrentUser
    ? "[Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryHive]::CurrentUser"
    : "[Microsoft.Win32.RegistryHive]::LocalMachine";
  return String.raw`
$ErrorActionPreference='Stop'
# Base64 values are ASCII either way; a console that refuses the switch keeps its own encoding.
try { [Console]::OutputEncoding=[System.Text.Encoding]::ASCII } catch { $encodingUnchanged=$true }
foreach ($hive in @(${hives})) {
  try {
    $base=[Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, [Microsoft.Win32.RegistryView]::Registry64)
    $key=$base.OpenSubKey('${INSTALL_KEY}')
    $value=$null
    if ($null -ne $key) { $value=$key.GetValue('InstallDir') }
    if ($value -is [string] -and $value.Length -gt 0) {
      [Console]::WriteLine($hive.ToString() + '|' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($value)))
    } else { [Console]::WriteLine($hive.ToString() + '|') }
  } catch { [Console]::WriteLine($hive.ToString() + '|!') }
}
`;
}

/** Parse the registry script's lines; unknown lines are dropped. */
export function parseInstallDirReadings(stdout: string): InstallDirReading[] {
  const roots: Record<string, InstallDirReading["root"]> = { CurrentUser: "HKCU", LocalMachine: "HKLM" };
  const readings: InstallDirReading[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^(CurrentUser|LocalMachine)\|(.*)$/.exec(line.trim());
    if (!match) continue;
    const root = roots[match[1]!]!;
    const data = match[2]!;
    if (data === "!") readings.push({ root, value: null, error: "the registry value could not be read" });
    else if (!data) readings.push({ root, value: null });
    else if (/^[A-Za-z0-9+/]+=*$/.test(data)) readings.push({ root, value: Buffer.from(data, "base64").toString("utf8") });
    else readings.push({ root, value: null, error: "the registry value was malformed" });
  }
  return readings;
}

/** The installer's InstallDir from HKLM and HKCU (64-bit view); [] when PowerShell could not run. */
export function readDesktopInstallDirs(includeCurrentUser = true): InstallDirReading[] {
  const encoded = Buffer.from(registryScript(includeCurrentUser), "utf16le").toString("base64");
  const result = spawnSync(resolveTrustedWindowsPowerShellExe(), [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded,
  ], { encoding: "utf8", timeout: DESKTOP_RUNTIME_PROBE_TIMEOUT_MS, windowsHide: true, shell: false, maxBuffer: 64 * 1024 });
  if (result.error || result.status !== 0) return [];
  return parseInstallDirReadings(result.stdout ?? "");
}

function runDesktopOcx(file: string, args: string[]): { status: number | null; stdout: string; timedOut: boolean } {
  const result = spawnSync(file, args, {
    encoding: "utf8", timeout: DESKTOP_RUNTIME_PROBE_TIMEOUT_MS, windowsHide: true, shell: false, maxBuffer: 64 * 1024,
    env: { ...process.env, [DESKTOP_RUNTIME_OPT_OUT_ENV]: "1" },
  });
  const timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
  return { status: result.error ? null : result.status, stdout: result.stdout ?? "", timedOut };
}

type Candidate = { usable: true; runtime: DesktopServiceRuntime } | { usable: false; reason: string };

/** A drive-letter path below a drive root: no UNC, device or relative form, no dot segments. */
function isCanonicalDrivePath(path: string): boolean {
  return /^[A-Za-z]:\\[^\\]/.test(path) && !path.split("\\").some(part => part === "." || part === ".." || part === "")
    && win32.normalize(path) === path;
}

/** True when `path` is `dir` or below it; a path on another drive is outside. */
function isInside(dir: string, path: string): boolean {
  const rel = win32.relative(dir.toLowerCase(), path.toLowerCase());
  return rel === "" || (!win32.isAbsolute(rel) && rel.split("\\")[0] !== "..");
}

/** Every directory from the drive root down to (excluding) `dir`. */
function ancestors(dir: string): string[] {
  const list: string[] = [];
  for (let current = win32.dirname(dir); ; current = win32.dirname(current)) {
    list.unshift(current);
    if (win32.dirname(current) === current) return list;
  }
}

function inspectCandidate(value: string, fallback: DurableBunRuntime, ordinaryUser: boolean, deps: DesktopRuntimeDeps): Candidate {
  const lstat = deps.lstat ?? ((path: string) => lstatSync(path));
  const realpath = deps.realpath ?? ((path: string) => realpathSync.native(path));
  const raw = value.trim().replaceAll("/", "\\");
  const dir = raw.length > 3 ? raw.replace(/\\+$/, "") : raw;
  if (!isCanonicalDrivePath(dir)) {
    return { usable: false, reason: "the folder is not an absolute local path" };
  }
  try {
    for (const path of [...ancestors(dir).slice(1), dir]) {
      const info = lstat(path);
      if (info.isSymbolicLink()) return { usable: false, reason: `${path} is a link or junction` };
      if (!info.isDirectory()) return { usable: false, reason: `${path} is not a folder` };
    }
    if (realpath(dir).toLowerCase() !== dir.toLowerCase()) return { usable: false, reason: "the folder path is not canonical" };
  } catch {
    return { usable: false, reason: "the folder does not exist" };
  }
  const ocx = win32.join(dir, "ocx.exe");
  const app = win32.join(dir, "opencodex-desktop.exe");
  for (const file of [ocx, app]) {
    let info: StatLike;
    try { info = lstat(file); } catch { return { usable: false, reason: `${win32.basename(file)} is missing` }; }
    if (info.isSymbolicLink() || !info.isFile()) return { usable: false, reason: `${win32.basename(file)} is not a regular file` };
  }
  const ancestry = ordinaryUser ? "trusted-ancestry" : "machine-trusted-ancestry";
  const privateWrite = ordinaryUser ? "write-private" : "machine-write-private";
  const entries: WindowsAclEntry[] = [
    ...ancestors(dir).map((path): WindowsAclEntry => ({ path, directory: true, policy: ancestry })),
    { path: dir, directory: true, policy: privateWrite },
    { path: ocx, directory: false, policy: privateWrite },
    { path: app, directory: false, policy: privateWrite },
  ];
  const aclTrusted = deps.aclTrusted ?? ((list: WindowsAclEntry[]) => verifyWindowsEntriesAcl(list, WINDOWS_OWNER_ACL_TIMEOUT_MS));
  if (!aclTrusted(entries)) return { usable: false, reason: ordinaryUser
    ? "the folder or its executables can be changed by other users"
    : "machine ownership and write protection could not be verified" };
  const run = deps.run ?? runDesktopOcx;
  const contracts = run(ocx, ["capabilities", "--contracts"]);
  if (contracts.status !== 0 || !contracts.stdout.split(/\r?\n/).some(line => line.trim() === DESKTOP_SERVICE_RUNTIME_CONTRACT)) {
    return { usable: false, reason: `this OpenCodex Desktop does not list ${DESKTOP_SERVICE_RUNTIME_CONTRACT}; update it first` };
  }
  const versionRun = run(ocx, ["--version"]);
  const version = versionRun.status === 0 ? /^opencodex (\S+)\s*$/m.exec(versionRun.stdout)?.[1] : undefined;
  if (!version) return { usable: false, reason: "its ocx.exe did not report a version" };
  return {
    usable: true,
    runtime: {
      path: ocx, source: "standalone", overrideEnv: fallback.overrideEnv, desktop: { dir, version },
      ...(ordinaryUser ? { fallback } : { [machineDesktopRuntimePath]: ocx }),
    },
  };
}

/**
 * When this CLI is a Desktop installation's own ocx.exe, the package runtime the service already
 * records becomes the wrapper's fallback, so moving a service onto the Desktop runtime from the
 * Desktop's command keeps the same rollback as moving it from the package.
 *
 * The recorded pair is baked into a wrapper that may run it later, so it passes the same checks
 * as a Desktop candidate: canonical local paths outside the Desktop folder, no links in the path,
 * regular files, and folders and files only this account or the system can change. Anything else
 * keeps the plain selection, which has no package fallback.
 */
function withRecordedPackageFallback(durable: DurableBunRuntime, deps: DesktopRuntimeDeps): DurableBunRuntime {
  const install = (deps.desktopInstall ?? windowsDesktopInstall)();
  if (!install || durable.path.toLowerCase() !== install.ocxExe.toLowerCase()) return durable;
  let state: ServiceInstallState | null;
  try { state = (deps.readState ?? readServiceInstallState)(); } catch { return durable; }
  const bun = state?.bunPath;
  const cli = state?.cliPath;
  if (!bun || !cli || state?.launcherPath) return durable;
  for (const file of [bun, cli]) {
    if (!isCanonicalDrivePath(file) || isInside(install.dir, file)) return durable;
  }
  const lstat = deps.lstat ?? ((path: string) => lstatSync(path));
  const realpath = deps.realpath ?? ((path: string) => realpathSync.native(path));
  const entries = new Map<string, WindowsAclEntry>();
  try {
    for (const file of [bun, cli]) {
      const parent = win32.dirname(file);
      for (const path of [...ancestors(parent).slice(1), parent]) {
        const info = lstat(path);
        if (info.isSymbolicLink() || !info.isDirectory()) return durable;
      }
      const info = lstat(file);
      if (info.isSymbolicLink() || !info.isFile()) return durable;
      if (realpath(file).toLowerCase() !== file.toLowerCase()) return durable;
      for (const path of ancestors(parent)) {
        if (!entries.has(path.toLowerCase())) entries.set(path.toLowerCase(), { path, directory: true, policy: "trusted-ancestry" });
      }
      entries.set(parent.toLowerCase(), { path: parent, directory: true, policy: "write-private" });
      entries.set(file.toLowerCase(), { path: file, directory: false, policy: "write-private" });
    }
  } catch { return durable; }
  const aclTrusted = deps.aclTrusted ?? ((list: WindowsAclEntry[]) => verifyWindowsEntriesAcl(list, WINDOWS_OWNER_ACL_TIMEOUT_MS));
  if (!aclTrusted([...entries.values()])) return durable;
  return {
    ...durable,
    desktop: { dir: install.dir, version: (deps.version ?? packageVersion)() },
    fallback: { path: bun, source: "bundled", overrideEnv: durable.overrideEnv, cli },
  };
}

/**
 * The runtime a service install or refresh bakes. Off Windows, for the native (WinSW) backend, for
 * a compiled CLI other than a Desktop's own, with the opt-out set or with an explicit
 * OPENCODEX_BUN_PATH override, this is exactly durableBunRuntime() and does no other I/O.
 */
export function selectServiceRuntime(backend: DesktopRuntimeBackend, deps: DesktopRuntimeDeps = {}): DurableBunRuntime {
  const durable = (deps.durable ?? durableBunRuntime)();
  const env = deps.env ?? process.env;
  if ((deps.platform ?? process.platform) !== "win32" || backend !== "scheduler") return durable;
  if (env[DESKTOP_RUNTIME_OPT_OUT_ENV] === "1") return durable;
  const ordinaryUser = deps.ordinaryUser ?? isOrdinaryUnelevatedWindowsUser;
  if (deps.standalone ?? isStandaloneBinary()) {
    return ordinaryUser() ? withRecordedPackageFallback(durable, deps) : durable;
  }
  if (durable.source === "override" || durable.source === "standalone") return durable;
  if (!deps.readInstallDirs && (deps.testGuardArmed ?? isTestHomeGuardArmed())) return durable;
  const log = deps.log ?? ((line: string) => console.log(line));
  const refused: string[] = [];
  // HKLM first: a machine-wide installation's folder is normally owned by Administrators, while an
  // HKCU value can be written by anything running as this account.
  const allowUserPaths = ordinaryUser();
  const readings = [...(deps.readInstallDirs ?? readDesktopInstallDirs)(allowUserPaths)]
    .sort((a, b) => (a.root === b.root ? 0 : a.root === "HKLM" ? -1 : 1));
  for (const reading of readings) {
    if (!reading.value || (!allowUserPaths && reading.root !== "HKLM")) continue;
    const candidate = inspectCandidate(reading.value, durable, allowUserPaths, deps);
    if (candidate.usable) {
      log(`Background service runtime: OpenCodex Desktop ${candidate.runtime.desktop.version} (${candidate.runtime.path}); `
        + "Desktop updates also update the service. Set OCX_NO_DESKTOP_HANDOFF=1 to keep this installation's runtime.");
      return candidate.runtime;
    }
    refused.push(`${reading.root} ${reading.value.trim()}: ${candidate.reason}`);
  }
  if (refused.length) {
    log(`Background service keeps this installation's runtime; OpenCodex Desktop was not used (${refused.join("; ")}).`);
  }
  return durable;
}

