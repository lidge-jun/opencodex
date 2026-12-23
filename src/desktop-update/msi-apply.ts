/**
 * The Windows MSI applier of `ocx update --desktop` (#8246): stage the verified MSI privately
 * (`./staging.ts`) and verify the staged copy again, move this process's own running `ocx.exe` aside
 * (`./image.ts`), run Windows Installer silently and wait for its exit code (`./msi.ts`), then read the
 * installed `ocx.exe` version back. Behaviour is the original Windows path, moved behind the applier
 * seam unchanged.
 */
import type { ApplyInput, ApplyOutcome, Capability, PayloadApplier } from "./apply";
import type { AcquireTimers } from "./acquire";
import type { WindowsDesktopInstall } from "./install";
import { describeMsiOutcome, isInstalled, runMsiInstall, type InstallerSpawn, type MsiOutcome } from "./msi";
import { WINDOWS_MSI_TARGET } from "./targets";
import type { InstallDirWriteProbeResult } from "../update/install-dir-access.mjs";

export interface StagingArea {
  /** Create a private, operation-owned directory and return its path. */
  create(): string;
  write(path: string, bytes: Uint8Array): void;
  read(path: string): Uint8Array;
  join(dir: string, name: string): string;
  /** Remove this operation's directory, keeping only the named files when any are given. */
  discard(dir: string, keep: readonly string[]): void;
}

export interface MsiApplierDeps {
  staging: StagingArea;
  /**
   * Rename the running `ocx.exe` image aside inside the installation (Windows allows renaming a
   * running executable) and return its new path, or null when this process is not running the
   * installed image. Without this, Windows Installer's Restart Manager closes this very process,
   * and everything sharing its console, to replace the file, and the install rolls back. Throws
   * when the image cannot be moved.
   */
  moveAsideOwnImage(): string | null;
  /**
   * After an install that did not complete, make sure the installed path holds an `ocx.exe`:
   * true when it already does or the moved image was put back.
   */
  restoreOwnImage(moved: string): boolean;
  /** Best effort: delete images earlier runs moved aside, and schedule `current` for deletion. */
  retireMovedImages(current: string | null): void;
  msiexecPath(): string;
  spawnInstaller: InstallerSpawn;
  timers: AcquireTimers;
  installerTimeoutMs?: number;
  readInstalledVersion(ocxExe: string): Promise<string | null>;
  /** Whether this process runs elevated; absent or throwing reports no elevation fact. */
  elevated?: () => boolean;
  /** Optional real-write probe of the install directory (avoids Windows readonly-attribute false positives). */
  writableDir?: (dir: string) => InstallDirWriteProbeResult;
}

export const INSTALLER_TIMEOUT_MS = 15 * 60_000;

function isDeniedWrite(code: string | undefined): boolean {
  return code === "EACCES" || code === "EPERM";
}

export function msiApplier(install: WindowsDesktopInstall, deps: MsiApplierDeps): PayloadApplier {
  return {
    target: WINDOWS_MSI_TARGET,
    runtimeHandoff: "restart",
    async capability(): Promise<Capability> {
      let elevated: boolean | null = null;
      try { elevated = deps.elevated ? deps.elevated() : null; } catch { elevated = null; }
      return { supported: true, elevation: elevated === null ? null : elevated ? "elevated" : "not-elevated", reason: null };
    },
    // Only a denied write is an elevation question; apply() probes again after the download.
    installBlocked() {
      const access = deps.writableDir?.(install.dir);
      return !access || access.ok ? null : { denied: isDeniedWrite(access.code), message: access.message };
    },
    pendingRecovery: () => null,
    recover: async () => null,
    // The per-home update mutex and Windows Installer's own mutex (exit 1618) serialize installs.
    lease: () => ({ release() {} }),
    restartAdvice: () => "quit and reopen OpenCodex Desktop",

    async apply(input: ApplyInput): Promise<ApplyOutcome> {
      const candidate = input.candidate;
      let dir: string | null = null;
      let logPath: string | null = null;
      let moved: string | null = null;
      let installer: MsiOutcome;
      // Best effort: a file still held open (msiexec, an indexer) stays in this operation's directory.
      const discard = (keep: readonly string[]) => {
        if (!dir) return;
        try { deps.staging.discard(dir, keep); } catch { /* left for the user or the next temp cleanup */ }
      };
      try {
        deps.retireMovedImages(null);
        dir = deps.staging.create();
        const msiPath = deps.staging.join(dir, `OpenCodex-${candidate.version}-windows-x64.msi`);
        logPath = deps.staging.join(dir, "msiexec.log");
        deps.staging.write(msiPath, input.bytes);
        input.verify(deps.staging.read(msiPath));
        if (deps.writableDir) {
          const access = deps.writableDir(install.dir);
          // Only a denied write is an elevation question. Disk-full, missing-path or probe
          // cleanup failures keep their own error and take the ordinary failure path.
          if (!access.ok && isDeniedWrite(access.code)) {
            discard([]);
            return {
              kind: "stopped",
              outcome: "elevation-required",
              exitCode: 77,
              reason: "elevation",
              installer: null,
              backup: null,
              message: `${access.message} Nothing was installed.`,
            };
          }
          if (!access.ok) throw new Error(`${access.message} Nothing was installed.`);
        }
        try { moved = deps.moveAsideOwnImage(); }
        catch (error) {
          throw new Error(`the running ${install.ocxExe} could not be moved aside for the installer (${error instanceof Error ? error.message : String(error)}); run this from an elevated terminal`);
        }
        input.log("Installing (Windows Installer, no UI)…");
        installer = await runMsiInstall({ msiexec: deps.msiexecPath(), msiPath, logPath, timeoutMs: deps.installerTimeoutMs ?? INSTALLER_TIMEOUT_MS },
          { spawn: deps.spawnInstaller, timers: deps.timers });
      } catch (error) {
        if (moved) deps.restoreOwnImage(moved);
        discard([]);
        throw error;
      }
      const installerView = { exitCode: installer.code, log: logPath, rebootRequired: installer.kind === "installed-reboot-required" };
      const previous = moved ? ` The previous ocx.exe is at ${moved}.` : "";
      if (!isInstalled(installer)) {
        // A finished, rolled-back install has restored the copy at the installed path; the moved image
        // goes back only if that path is empty. An installer that may still be running is left alone
        // with everything it may hold open: the package, the log and the moved image.
        const uncertain = installer.kind === "uncertain";
        const restored = moved && !uncertain ? deps.restoreOwnImage(moved) : false;
        const stranded = moved && !restored ? ` The previous ocx.exe is at ${moved}.` : "";
        if (!uncertain) discard(logPath ? [logPath] : []);
        return { kind: "stopped", outcome: uncertain ? "installer-uncertain" : "installer-failed", exitCode: uncertain ? 3 : 1,
          installer: installerView, reason: installer.kind, backup: null,
          message: `${describeMsiOutcome(installer)} Log: ${logPath}${uncertain ? ` The staged installer is kept in ${dir}.` : ""}${stranded}` };
      }
      input.log(describeMsiOutcome(installer));

      // Read the installed binary back; the moved image is retired only once it matches.
      const readBack = await deps.readInstalledVersion(install.ocxExe);
      if (readBack !== candidate.version) {
        discard(logPath ? [logPath] : []);
        const reboot = installer.kind === "installed-reboot-required";
        return { kind: "stopped", outcome: reboot ? "reboot-required" : "installed-version-mismatch", exitCode: reboot ? 2 : 3,
          installer: installerView, reason: "installed_version", backup: null,
          message: reboot
            ? `The installer finished but ${install.ocxExe} still reports ${readBack ?? "no version"}; restart Windows to complete the update to ${candidate.version}. Log: ${logPath}${previous}`
            : `The installer reported success but ${install.ocxExe} reports ${readBack ?? "no version"}, not ${candidate.version}. Log: ${logPath}${previous}` };
      }
      deps.retireMovedImages(moved);
      discard([]);
      return { kind: "installed", installer: { ...installerView, log: null }, backup: null, rebootRequired: installerView.rebootRequired, finalize: () => {} };
    },
  };
}
