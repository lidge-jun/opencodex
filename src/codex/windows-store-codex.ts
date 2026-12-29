import { execFileSync } from "node:child_process";
import { win32 } from "node:path";
import { resolveTrustedWindowsPowerShellExe } from "../lib/windows-elevation";
import { loadSystemPowerShellModules } from "../lib/powershell-system-modules";
import {
  CODEX_PACKAGE_FAMILY,
  CODEX_STORE_PUBLISHER,
  DESKTOP_PACKAGE_PATH_GUARD_SCRIPT,
} from "./desktop-compatibility/windows-package-proof";

const WINDOWS_STORE_CODEX_TIMEOUT_MS = 5_000;
const WINDOWS_STORE_CODEX_MAX_BUFFER = 64 * 1024;
const WINDOWS_STORE_CODEX_MAX_STDOUT_BYTES = 32 * 1024;
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:\\/;
const WINDOWS_STORE_FULL_NAME = /^OpenAI\.Codex_[A-Za-z0-9._-]+_2p2nqsd0c76g0$/;

export interface WindowsStoreCodexDiscoveryDeps {
  platform?: NodeJS.Platform;
  signal?: AbortSignal;
  discoverWindowsStoreCodex?: () => string | null;
  discoverWindowsStoreCodexAsync?: (signal?: AbortSignal) => Promise<string | null>;
  execFileSync?: unknown;
  execFile?: unknown;
  existsSync?: unknown;
  readdirSync?: unknown;
  statSync?: unknown;
}

function hasMockedDiscoverySeams(deps: WindowsStoreCodexDiscoveryDeps): boolean {
  return Boolean(
    deps.execFileSync
    || deps.execFile
    || deps.existsSync
    || deps.readdirSync
    || deps.statSync,
  );
}

export type WindowsStoreCodexExecAsync = (
  file: string,
  args: string[],
  options: {
    encoding: "utf8";
    stdio: ["ignore", "pipe", "ignore"];
    timeout: number;
    windowsHide: boolean;
    signal?: AbortSignal;
    maxBuffer?: number;
  },
) => Promise<string>;

/**
 * Resolve the current user's registered Microsoft Store `OpenAI.Codex` package
 * and verify package identity, canonical install root, reparse-free ancestry,
 * and presence of the bundled `app\resources\codex.exe` binary (#9669).
 */
export const WINDOWS_STORE_CODEX_DISCOVERY_SCRIPT = [
  "$ErrorActionPreference='Stop'; $env:PSModulePath=[IO.Path]::Combine($PSHOME,'Modules')",
  loadSystemPowerShellModules("Microsoft.PowerShell.Management", "Microsoft.PowerShell.Utility", "Appx"),
  DESKTOP_PACKAGE_PATH_GUARD_SCRIPT,
  "$packages=@(Get-AppxPackage -Name OpenAI.Codex -PackageTypeFilter Main)",
  "if($packages.Count -ne 1){return}",
  "$p=$packages[0]",
  `if($p.PackageFamilyName -cne '${CODEX_PACKAGE_FAMILY}' -or $p.Publisher -cne '${CODEX_STORE_PUBLISHER}' -or $p.SignatureKind -ne 'Store' -or $p.Status -ne 'Ok' -or $p.IsDevelopmentMode -ne $false){return}`,
  "if(-not $p.InstallLocation -or [IO.Path]::GetFileName($p.InstallLocation) -cne $p.PackageFullName){return}",
  String.raw`$exePath=Join-Path $p.InstallLocation 'app\resources\codex.exe'`,
  "if(-not (Test-Path -LiteralPath $exePath -PathType Leaf)){return}",
  "[void](Assert-DesktopPackagePath $exePath)",
  "@{packageFamilyName=[string]$p.PackageFamilyName;packageFullName=[string]$p.PackageFullName;publisher=[string]$p.Publisher;signatureKind=[string]$p.SignatureKind;status=[string]$p.Status;isDevelopmentMode=[bool]$p.IsDevelopmentMode;installLocation=[string]$p.InstallLocation;executablePath=[string]$exePath}|ConvertTo-Json -Compress",
].join("\n");

/** Strictly validate the structured Store discovery payload before admitting the candidate path. */
export function parseWindowsStoreCodexDiscovery(stdout: string): string | null {
  if (!stdout || Buffer.byteLength(stdout, "utf8") > WINDOWS_STORE_CODEX_MAX_STDOUT_BYTES) return null;
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (
    record.packageFamilyName !== CODEX_PACKAGE_FAMILY
    || record.publisher !== CODEX_STORE_PUBLISHER
    || record.signatureKind !== "Store"
    || record.status !== "Ok"
    || record.isDevelopmentMode !== false
  ) {
    return null;
  }
  const packageFullName = typeof record.packageFullName === "string" ? record.packageFullName : "";
  const installLocation = typeof record.installLocation === "string" ? record.installLocation : "";
  const executablePath = typeof record.executablePath === "string" ? record.executablePath : "";
  if (!WINDOWS_STORE_FULL_NAME.test(packageFullName)) return null;
  if (
    !WINDOWS_DRIVE_PATH.test(installLocation)
    || installLocation.includes("/")
    || installLocation.endsWith("\\")
    || win32.normalize(installLocation) !== installLocation
    || win32.basename(installLocation) !== packageFullName
  ) {
    return null;
  }
  const expectedExe = win32.join(installLocation, "app", "resources", "codex.exe");
  if (
    !WINDOWS_DRIVE_PATH.test(executablePath)
    || executablePath.includes("/")
    || win32.normalize(executablePath) !== executablePath
    || executablePath.toLowerCase() !== expectedExe.toLowerCase()
  ) {
    return null;
  }
  return expectedExe;
}

export function discoverWindowsStoreCodexSync(deps: WindowsStoreCodexDiscoveryDeps): string | null {
  if ((deps.platform ?? process.platform) !== "win32") return null;
  if (deps.discoverWindowsStoreCodex) {
    try { return deps.discoverWindowsStoreCodex(); } catch { return null; }
  }
  // Never spawn host PowerShell or leak a real Windows Store install into mocked FS/exec tests.
  if (process.platform !== "win32" || hasMockedDiscoverySeams(deps)) return null;
  try {
    const stdout = execFileSync(
      resolveTrustedWindowsPowerShellExe(),
      ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_STORE_CODEX_DISCOVERY_SCRIPT],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: WINDOWS_STORE_CODEX_TIMEOUT_MS,
        maxBuffer: WINDOWS_STORE_CODEX_MAX_BUFFER,
        windowsHide: true,
      },
    );
    return parseWindowsStoreCodexDiscovery(stdout);
  } catch {
    return null;
  }
}

export async function discoverWindowsStoreCodexAsync(
  deps: WindowsStoreCodexDiscoveryDeps,
  execAsync: WindowsStoreCodexExecAsync,
): Promise<string | null> {
  if ((deps.platform ?? process.platform) !== "win32") return null;
  if (deps.discoverWindowsStoreCodexAsync) {
    try { return await deps.discoverWindowsStoreCodexAsync(deps.signal); }
    catch (error) {
      if (deps.signal?.aborted) throw error;
      return null;
    }
  }
  if (deps.discoverWindowsStoreCodex) {
    try { return deps.discoverWindowsStoreCodex(); } catch { return null; }
  }
  // Never spawn host PowerShell or leak a real Windows Store install into mocked FS/exec tests.
  if (process.platform !== "win32" || hasMockedDiscoverySeams(deps)) return null;
  try {
    const stdout = await execAsync(
      resolveTrustedWindowsPowerShellExe(),
      ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_STORE_CODEX_DISCOVERY_SCRIPT],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: WINDOWS_STORE_CODEX_TIMEOUT_MS,
        maxBuffer: WINDOWS_STORE_CODEX_MAX_BUFFER,
        windowsHide: true,
        signal: deps.signal,
      },
    );
    return parseWindowsStoreCodexDiscovery(stdout);
  } catch (error) {
    if (deps.signal?.aborted) throw error;
    return null;
  }
}
