/**
 * Windows adapter for the Codex desktop-app restart.
 *
 * Moved from `desktop-app-restart.ts`. Behaviour is the Appx/CIM/taskkill path
 * that already shipped: runtime package discovery, current-user owner scoping
 * (token SID, GetOwner fallback), CloseMainWindow then taskkill /T /F, relaunch
 * through the discovered AUMID. The shape is DesktopAppAdapter so the ladder, not
 * this file, owns PID-reuse re-verification and the fail-closed sequencing.
 *
 * Measured (devlog/_fin/260913_cross_platform_desktop_app_restart/001_platform_topology.md §3):
 * OpenAI.Codex MSIX, ChatGPT.exe, InstallLocation under WindowsApps.
 */
import { execFileSync } from "node:child_process";
import { sep, win32 } from "node:path";
import { quotePowerShell } from "../../lib/powershell-quote.mjs";
import { resolveTrustedWindowsPowerShellExe, resolveTrustedWindowsTaskkillExe } from "../../lib/windows-elevation";
import { activateWindowsCodexCompatibility, assertWindowsCompatibilityContext, captureWindowsCompatibilityContext } from "../desktop-compatibility/windows-package-command";
import { READ_WINDOWS_DESKTOP_PAYLOAD, windowsDesktopPayloadEnv } from "./windows-command-payload";
import { WINDOWS_TOKEN_SID_POWERSHELL, WINDOWS_TOKEN_TYPE_POWERSHELL } from "../app-server-processes";
import {
  isUnderRoot,
  type DesktopAppAdapter,
  type DesktopAppInstall,
  type DesktopExec,
  type DesktopProcess,
} from "./types";

/** Every probe is bounded; PowerShell module loading is the slow part. */
const PROBE_TIMEOUT_MS = 10_000;
const MAX_ANCESTRY_HOPS = 16;
const SHELL_BASENAME = "chatgpt.exe";

const POWERSHELL_PROBE_OPTIONS = { timeout: PROBE_TIMEOUT_MS, windowsHide: true } as const;

/**
 * isUnderRoot checks a lexical path boundary and is case-sensitive. Windows
 * membership is case-insensitive, and this file is executed by Unix CI against
 * mixed slash paths, so both slash forms are folded onto the host separator first.
 * The boundary itself — sibling `OpenAI.Codex-evil` must not match root
 * `OpenAI.Codex` — is still isUnderRoot's, which is why the PowerShell
 * StartsWith is only a cheap pre-filter.
 */
function toHostMembershipPath(windowsPath: string): string {
  const lowered = windowsPath.toLowerCase();
  return lowered.replace(/[\\/]/g, sep);
}

function isMemberExecutable(executable: string, root: string): boolean {
  return isUnderRoot(toHostMembershipPath(executable), toHostMembershipPath(root));
}

/**
 * Runtime discovery, never a hardcoded identifier. The beta MSIX package family
 * changes between builds, so a literal AUMID would silently stop matching and
 * then either do nothing or — worse — match a package we did not mean.
 */
export const WINDOWS_PACKAGE_DISCOVERY_SCRIPT = [
    "$ErrorActionPreference='SilentlyContinue'",
    "Import-Module Appx -ErrorAction SilentlyContinue",
    "$p = Get-AppxPackage -Name OpenAI.Codex",
    "if (-not $p) { $p = Get-AppxPackage -Name OpenAI.CodexBeta }",
    "if (-not $p -or -not $p.InstallLocation) { 'MISS' } else {",
    "  $p.PackageFamilyName; $p.InstallLocation; \"$($p.PackageFamilyName)!App\"",
    "}",
  ].join("; ");

export function parseWindowsDesktopPackage(stdout: string): DesktopAppInstall | null {
  const lines = stdout.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0);
  if (lines.length < 3 || lines[0] === "MISS") return null;
  const [family, installLocation, aumid] = lines;
  if (!family || !installLocation || !aumid) return null;
  return { id: family, root: installLocation, relaunch: aumid };
}

function discoverPackage(exec: DesktopExec): DesktopAppInstall | null {
  let stdout: string;
  try {
    stdout = exec(resolveTrustedWindowsPowerShellExe(), ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_PACKAGE_DISCOVERY_SCRIPT], POWERSHELL_PROBE_OPTIONS);
  } catch {
    return null;
  }
  return parseWindowsDesktopPackage(stdout);
}

/**
 * Only `ChatGPT.exe` processes whose image lives under the discovered install
 * location AND owned by the current user. The install location alone is not
 * enough: an MSIX package under `WindowsApps` is shared, so on a multi-user
 * machine another account's Codex desktop matches the same path. The app-server
 * collector scopes by owner for exactly this reason.
 *
 * `CreationDate` is captured so a PID can be re-verified before it is signalled;
 * a graceful-close window is long enough for Windows to recycle a PID.
 *
 * ExecutablePath is included so membership can be decided by {@link isUnderRoot}
 * rather than by PowerShell's `StartsWith`, which is a prefix test and would
 * admit a sibling `OpenAI.Codex-evil` directory.
 */
export const WINDOWS_PACKAGE_PROCESS_SCRIPT = [
    "$ErrorActionPreference='Stop'",
    READ_WINDOWS_DESKTOP_PAYLOAD,
    "$root = $payload.root.Replace('/', '\\')",
    "$ErrorActionPreference='SilentlyContinue'",
    "$id = [Security.Principal.WindowsIdentity]::GetCurrent()",
    "$me = $id.Name",
    "$mySid = $id.User.Value",
    // Token SID first, GetOwner only when it cannot be read: one GetOwner per Electron
    // process (a dozen here) outran PROBE_TIMEOUT_MS, so the list came back null.
    WINDOWS_TOKEN_TYPE_POWERSHELL,
    "Get-CimInstance Win32_Process -Filter \"Name='ChatGPT.exe'\" |",
    "  Where-Object { $_.ExecutablePath -and $_.ExecutablePath.Replace('/', '\\').StartsWith($root, 'OrdinalIgnoreCase') } |",
    "  ForEach-Object {",
    WINDOWS_TOKEN_SID_POWERSHELL,
    "    $owner = $null",
    "    if ($reused) { return }",
    "    if ($sid) { if ($sid -eq $mySid) { $owner = $me } } else {",
    "      $o = Invoke-CimMethod -InputObject $_ -MethodName GetOwner",
    "      if ($o -and $o.ReturnValue -eq 0 -and $o.User) { $owner = if ($o.Domain) { \"$($o.Domain)\\$($o.User)\" } else { $o.User } }",
    "    }",
    "    if ($owner -and $owner -ieq $me) {",
    "      $encoded=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$_.CommandLine))",
    "      \"$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.ToString('o')) $($_.ExecutablePath)`t$encoded\"",
    "    }",
    "  }",
  // Newlines separate PowerShell statements (#2557).
  ].join("\n");

function listPackageProcesses(exec: DesktopExec, install: DesktopAppInstall): DesktopProcess[] | null {
  let stdout: string;
  try {
    stdout = exec(resolveTrustedWindowsPowerShellExe(), ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_PACKAGE_PROCESS_SCRIPT],
      { ...POWERSHELL_PROBE_OPTIONS, env: windowsDesktopPayloadEnv({ root: install.root }) });
  } catch {
    // A probe that could not run is NOT proof the app is absent. Returning [] here made a
    // failed enumeration indistinguishable from "no targets", so the CLI reported the app as
    // not running and skipped a restart the user had explicitly asked for.
    return null;
  }
  return parseWindowsPackageProcesses(stdout, install);
}

export function parseWindowsPackageProcesses(stdout: string, install: DesktopAppInstall): DesktopProcess[] {
  const processes: DesktopProcess[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const parsed = parseProcessLine(line, install.root);
    if (parsed) processes.push(parsed);
  }
  return processes;
}

function parseProcessLine(line: string, root: string): DesktopProcess | null {
  const [listing, encoded, ...extra] = line.split("\t");
  if (extra.length || (encoded && (encoded.length > 65_536 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)))) return null;
  const match = /^\s*(\d+)\s+(\d+)\s+(\S+)(?:\s+(.+))?$/.exec(listing ?? "");
  if (!match) return null;
  const pid = Number(match[1]);
  const parentPid = Number(match[2]);
  const createdAt = match[3] ?? "";
  const listed = (match[4] ?? "").trim();
  // The live probe emits ExecutablePath. Historical listings, and the tests that
  // script them, were three tokens because the PowerShell filter is already
  // Name='ChatGPT.exe' under root. Synthesize that image so executable is
  // populated without treating a missing path as a different process.
  const executable = listed.length > 0 ? listed : `${root.replace(/[\\/]+$/, "")}\\ChatGPT.exe`;
  if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(parentPid) || !createdAt || !executable) {
    return null;
  }
  // Authoritative membership. PowerShell StartsWith already cheap-filtered, but
  // that test is a string prefix and is how a sibling install would sneak in.
  if (!isMemberExecutable(executable, root)) return null;
  return { pid, parentPid, createdAt, executable,
    ...(encoded !== undefined ? { commandLine: Buffer.from(encoded, "base64").toString("utf8") } : {}) };
}

/**
 * Full Windows parent chain for this process, innermost first.
 *
 * `process.ppid` is one level, which is not enough: a terminal hosted inside the
 * desktop app sits several hops below `ChatGPT.exe`, so a one-level check would
 * miss the exact case the guard exists for and we would terminate our own host.
 * The chain therefore comes from CIM, with a bound so a corrupted parent cycle
 * cannot spin.
 */
function windowsAncestryPids(exec: DesktopExec): number[] {
  const chain: number[] = [process.pid];
  let current = process.pid;
  for (let hop = 0; hop < MAX_ANCESTRY_HOPS; hop++) {
    let stdout: string;
    try {
      stdout = exec(resolveTrustedWindowsPowerShellExe(), [
        "-NoProfile", "-NonInteractive", "-Command",
        `$ErrorActionPreference='SilentlyContinue'; (Get-CimInstance Win32_Process -Filter "ProcessId=${current}").ParentProcessId`,
      ], POWERSHELL_PROBE_OPTIONS);
    } catch {
      // An unreadable chain must not be read as "not our ancestor".
      return [];
    }
    const trimmed = stdout.trim();
    // Empty output means the pid has no live CIM entry: a CLEAN end of chain, not
    // a read failure. Windows never reparents orphans, so the detached handoff
    // helper always has a dead parent link once its caller exits. Reading that as
    // unreadable would make the helper refuse forever and the feature would never
    // work on Windows.
    if (trimmed === "") return chain;
    const parent = Number(trimmed);
    if (!Number.isSafeInteger(parent) || parent <= 0) return chain;
    if (chain.includes(parent)) return chain;
    chain.push(parent);
    current = parent;
  }
  // Bound reached without finding the top. A truncated chain silently defeats the
  // self-ancestry intersection, so this reports "could not establish" instead.
  return [];
}

export const windowsDesktopAppAdapter: DesktopAppAdapter = {
  discover(exec): DesktopAppInstall | null {
    return discoverPackage(exec);
  },

  listProcesses(exec, install): DesktopProcess[] | null {
    return listPackageProcesses(exec, install);
  },

  isShell(entry): boolean {
    return win32.basename(entry.executable).toLowerCase() === SHELL_BASENAME;
  },

  ancestryPids(exec): number[] {
    return windowsAncestryPids(exec);
  },

  requestQuit(exec, _install, root): void {
    exec(resolveTrustedWindowsPowerShellExe(), [
      "-NoProfile", "-NonInteractive", "-Command",
      `$p = Get-Process -Id ${root.pid} -ErrorAction SilentlyContinue; if ($p) { [void]$p.CloseMainWindow() }`,
    ], POWERSHELL_PROBE_OPTIONS);
  },

  forceStop(exec, root): void {
    exec(resolveTrustedWindowsTaskkillExe(), ["/PID", String(root.pid), "/T", "/F"], POWERSHELL_PROBE_OPTIONS);
  },

  captureRelaunchContext(_exec, install, processes): Record<string, string> {
    return captureWindowsCompatibilityContext(processes, install);
  },

  relaunch(exec, install, context): void {
    if (context.codexCompatibilityPacUrl) {
      const launch = assertWindowsCompatibilityContext(context, install);
      try { activateWindowsCodexCompatibility(exec, launch.build, launch.pacUrl); }
      catch (error) { launch.fence(); throw error; }
      return;
    }
    // Throws on failure so the ladder reports relaunch_failed. The old code
    // returned targets_survived here, which was dishonest: everything HAD died
    // and it was the relaunch that failed.
    exec(resolveTrustedWindowsPowerShellExe(), [
      "-NoProfile", "-NonInteractive", "-Command",
      "Start-Process " + quotePowerShell("shell:AppsFolder\\" + install.relaunch),
    ], POWERSHELL_PROBE_OPTIONS);
  },
};

export const windowsDefaultExec: DesktopExec = (file, args, options) => execFileSync(file, [...args], {
  encoding: "utf-8",
  timeout: options?.timeout ?? PROBE_TIMEOUT_MS,
  windowsHide: options?.windowsHide ?? true,
  env: options?.env,
});
