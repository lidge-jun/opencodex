/**
 * Production composition of `ocx update --desktop` (#8246). The decisions live in
 * `./headless.ts` and the appliers; this file only binds them to the network, the filesystem,
 * the platform installer, the runtime record and the terminal. Under `--json` every exit, the
 * refusals before any installation is known included, prints exactly one
 * `ocx.desktop.headless-update/1` document on stdout; progress goes to stderr.
 */
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { getConfigDir } from "../config";
import { packageVersion } from "../lib/package-version";
import { findLiveProxy } from "../server/proxy-liveness";
import { requestBoundSystemRestart } from "../cli/system-restart-client";
import { CLIENT_RESTART_REQUEST_MIN_REMAINING_MS } from "../lib/system-restart-contract";
import { inspectDesktopSupervision, trustedWindowsSystemDirectory, windowsProcessPair } from "../service/desktop-supervision.mjs";
import { tryAcquireUpdateSyncMutex } from "../update/sync-update-mutex.mjs";
import { acquireBounded, fetchAcquireTransport, realAcquireTimers } from "./acquire";
import { DRAIN_DEADLINE_MS, DRAIN_STOP_DEADLINE_ENV, parseDrainResult, serviceRestartFailureDetail } from "./drain";
import { HEADLESS_EXIT, headlessEarlyResult, runHeadlessDesktopUpdate, type HeadlessDeps, type HeadlessResult } from "./headless";
import { detectDesktopInstall, installOcx, readBundleInfo, type HeadlessInstall } from "./install";
import { ownImageMover } from "./image";
import { createStagingDirectory, processIsElevated, windowsStagingDeps } from "./staging";
import { probeInstallDirectoryWritable } from "../update/install-dir-access.mjs";
import { macApplier } from "./macos";
import { debApplier } from "./linux";
import type { PayloadApplier } from "./apply";
import type { RuntimeReplaceDeps } from "./runtime";
import { captureLinuxRuntime, captureMacRuntime, debSystemDeps, linuxProcessImage, macSystemDeps, posixProcessImage, revalidateLinuxRuntime, revalidateMacRuntime } from "./posix-system";
import { parseStrictSemver } from "../lib/strict-semver";
import type { DesktopChannel } from "./channel";

export const HEADLESS_USAGE = "Usage: ocx update --desktop [--check] [--json] [--tag <latest|preview>] [--version <version>]";
/**
 * The deadline handed to the bound restart request. A connected client refuses to ask for a
 * restart it could not finish (and roll back) inside this window, so it must cover that budget.
 */
export const RESTART_REQUEST_WINDOW_MS = CLIENT_RESTART_REQUEST_MIN_REMAINING_MS + 5_000;
const SERVICE_RESTART_TIMEOUT_MS = 150_000;
const VERSION_PROBE_TIMEOUT_MS = 20_000;

/**
 * --version pins the published version this run may install (#9395); without it the newest published one is used.
 * --tag preview lets this run consider previews; nothing is remembered for the next one.
 */
export function parseHeadlessArgs(args: readonly string[]): { ok: true; check: boolean; json: boolean; version?: string; channel?: DesktopChannel } | { ok: false } {
  let desktop = false, check = false, json = false;
  let version: string | undefined;
  let channel: DesktopChannel | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--desktop" && !desktop) desktop = true;
    else if (arg === "--check" && !check) check = true;
    else if (arg === "--json" && !json) json = true;
    else if (arg === "--version" && version === undefined) {
      const value = args[++index];
      if (value === undefined || value.length > 128 || parseStrictSemver(value) === null) return { ok: false };
      version = value;
    } else if (arg === "--tag" && channel === undefined) {
      const value = args[++index];
      if (value !== "latest" && value !== "preview") return { ok: false };
      channel = value;
    } else return { ok: false };
  }
  return desktop ? { ok: true, check, json, ...(version === undefined ? {} : { version }), ...(channel === undefined ? {} : { channel }) } : { ok: false };
}

/** `opencodex <version>` from a bounded `--version` run of the installed executable. */
export function parseVersionOutput(output: string): string | null {
  const match = /^opencodex (\S+)\s*$/m.exec(output);
  return match ? match[1]! : null;
}

async function readInstalledVersion(ocxExe: string): Promise<string | null> {
  try {
    const child = Bun.spawn([ocxExe, "--version"], {
      stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true, timeout: VERSION_PROBE_TIMEOUT_MS,
    });
    const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return code === 0 ? parseVersionOutput(output.slice(0, 4096)) : null;
  } catch {
    return null;
  }
}

/** The installed CLI's own `ocx stop --json`, as the app's update drain runs it. */
async function drainRuntime(ocx: string): Promise<{ ok: boolean; detail?: string }> {
  try {
    const child = Bun.spawn([ocx, "stop", "--json"], {
      stdin: "ignore", stdout: "pipe", stderr: "ignore", windowsHide: true, timeout: DRAIN_DEADLINE_MS + 10_000,
      env: { ...process.env, [DRAIN_STOP_DEADLINE_ENV]: String(DRAIN_DEADLINE_MS - 3_000) },
    });
    const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    return parseDrainResult(output.slice(-65_536), code);
  } catch {
    return { ok: false, detail: "the installed ocx stop could not run" };
  }
}

function desktopSupervisor(pid: number): string | null {
  const evidence = inspectDesktopSupervision({ targetPid: pid });
  return evidence.kind === "desktop" && evidence.runtimePid === pid ? evidence.app : null;
}

/** The installed CLI's `ocx service restart`, which confirms a different serving pid or exits 1. */
async function restartService(ocx: string): Promise<{ ok: boolean; detail?: string }> {
  try {
    const child = Bun.spawn([ocx, "service", "restart"], {
      stdin: "ignore", stdout: "ignore", stderr: "pipe", windowsHide: true, timeout: SERVICE_RESTART_TIMEOUT_MS,
    });
    const [errors, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    if (code === 0) return { ok: true };
    return { ok: false, detail: serviceRestartFailureDetail(errors.slice(-65_536), code) };
  } catch {
    return { ok: false, detail: "the installed ocx service restart could not run" };
  }
}

function print(result: HeadlessResult, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(result));
    return;
  }
  const line = result.message;
  if (result.exitCode === HEADLESS_EXIT.ok) console.log(`✅ ${line}`);
  else console.error(`❌ ${line}`);
}

function runtimeDeps(install: HeadlessInstall): RuntimeReplaceDeps {
  const ocx = installOcx(install);
  return {
    findLive: () => findLiveProxy(),
    runtimeImage: pid => (install.platform === "macos" ? posixProcessImage(pid)
      : install.platform === "linux" ? linuxProcessImage(pid) : windowsProcessPair(pid).child?.exe ?? null),
    requestRestart: (live, targetVersion) => requestBoundSystemRestart(live, Date.now() + RESTART_REQUEST_WINDOW_MS,
      { cliVersion: targetVersion, respawnRunsInstalledImage: true }),
    desktopSupervisor,
    drainRuntime: () => drainRuntime(ocx),
    restartService: () => restartService(ocx),
    now: Date.now,
    wait: ms => Bun.sleep(ms),
    ...(install.platform === "macos" ? {
      capture: async (live: { pid: number; port: number }, installedExe: string) => captureMacRuntime(live.pid, live.port, installedExe, desktopSupervisor),
      revalidate: revalidateMacRuntime,
    } : {}),
    ...(install.platform === "linux" ? {
      capture: async (live: { pid: number; port: number }, installedExe: string) => captureLinuxRuntime(live.pid, live.port, installedExe, desktopSupervisor),
      revalidate: revalidateLinuxRuntime,
    } : {}),
  };
}

function applierFor(install: HeadlessInstall): PayloadApplier | undefined {
  if (install.platform === "macos") return macApplier(install, macSystemDeps(readInstalledVersion, readBundleInfo));
  if (install.platform === "linux") return debApplier(install, debSystemDeps(readInstalledVersion));
  return undefined;
}

async function runCommand(args: readonly string[], version: string): Promise<number> {
  const jsonRequested = args.includes("--json");
  const parsed = parseHeadlessArgs(args);
  if (!parsed.ok) {
    if (jsonRequested) print(headlessEarlyResult("usage", HEADLESS_EXIT.usage, version, HEADLESS_USAGE), true);
    else console.error(HEADLESS_USAGE);
    return HEADLESS_EXIT.usage;
  }
  const detected = detectDesktopInstall();
  if (!detected || detected.kind === "appimage") {
    const message = detected?.kind === "appimage"
      ? "This OpenCodex Desktop runs as an AppImage, which ocx update --desktop does not update; use the app's own updater (tray → Check for Updates), or install the Debian package."
      : "ocx update --desktop updates an OpenCodex Desktop installation and must be run with that installation's own ocx: "
        + "\"C:\\\\Program Files\\\\OpenCodex\\\\ocx.exe\" on Windows, /Applications/OpenCodex.app/Contents/MacOS/ocx on macOS, /usr/bin/ocx from the open-codex Debian package on Linux. "
        + "On other installations use 'ocx update', or the app's own updater (tray → Check for Updates).";
    const result = headlessEarlyResult("unsupported-installation", HEADLESS_EXIT.usage, version, message, detected?.kind === "appimage"
      ? { platform: "linux", installKind: "appimage", capability: { supported: false, elevation: null, reason: "appimage" } }
      : { capability: { supported: false, elevation: null, reason: "not-a-desktop-installation" } });
    print(result, parsed.json);
    return result.exitCode;
  }
  const install = detected;
  const log = (line: string) => (parsed.json ? console.error : console.log)(line);
  let mutex: ReturnType<typeof tryAcquireUpdateSyncMutex> | null = null;
  if (!parsed.check) {
    mutex = tryAcquireUpdateSyncMutex(getConfigDir(), "update");
    if (mutex.kind === "busy") {
      const result = headlessEarlyResult("busy", HEADLESS_EXIT.unchanged, version,
        `opencodex: another ${mutex.holder === "sync" ? "sync" : "update"} is in progress for this home; retry when it finishes.`,
        { platform: install.platform, installKind: install.kind, reason: "home_busy" });
      if (parsed.json) print(result, true);
      else console.error(result.message);
      return result.exitCode;
    }
  }
  try {
    const runtime = runtimeDeps(install);
    const deps: HeadlessDeps = {
      install,
      currentVersion: version,
      fetch: (url, maxBytes) => acquireBounded(url, { maxBytes }, { transport: fetchAcquireTransport, timers: realAcquireTimers }),
      runtime,
      log,
    };
    const applier = applierFor(install);
    if (applier) deps.applier = applier;
    else if (install.platform === "windows") {
      Object.assign(deps, {
        staging: {
          create: () => createStagingDirectory(windowsStagingDeps),
          write: (path: string, bytes: Uint8Array) => writeFileSync(path, bytes, { flag: "wx", mode: 0o600 }),
          read: (path: string) => new Uint8Array(readFileSync(path)),
          join: (dir: string, name: string) => join(dir, name),
          discard: (dir: string, keep: readonly string[]) => {
            if (!keep.length) { rmSync(dir, { recursive: true, force: true }); return; }
            for (const name of readdirSync(dir)) {
              const path = join(dir, name);
              if (!keep.includes(path)) rmSync(path, { force: true });
            }
          },
        },
        ...ownImageMover(install),
        msiexecPath: () => win32.join(trustedWindowsSystemDirectory(), "msiexec.exe"),
        spawnInstaller: (file: string, installerArgs: readonly string[]) => {
          const child = Bun.spawn([file, ...installerArgs], { stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true });
          return { exited: child.exited };
        },
        timers: realAcquireTimers,
        readInstalledVersion,
        elevated: processIsElevated,
        writableDir: dir => probeInstallDirectoryWritable(dir, { platform: "win32" }),
      } satisfies Partial<HeadlessDeps>);
    }
    let result: HeadlessResult;
    try { result = await runHeadlessDesktopUpdate({ check: parsed.check, channel: parsed.channel, ...(parsed.version === undefined ? {} : { expectedVersion: parsed.version }) }, deps); }
    catch (error) {
      result = headlessEarlyResult("failed", HEADLESS_EXIT.uncertain, version,
        `The update stopped unexpectedly (${error instanceof Error ? error.message : String(error)}). Run 'ocx update --desktop --check' to see the current state.`,
        { platform: install.platform, installKind: install.kind, reason: "internal" });
    }
    print(result, parsed.json);
    return result.exitCode;
  } finally {
    if (mutex?.kind === "acquired") mutex.release();
  }
}

/**
 * `ocx update --desktop`: every exit after argument parsing, an unexpected throw in detection,
 * locking or wiring included, still ends in one result (a JSON document under `--json`).
 */
export async function runHeadlessDesktopUpdateCommand(args: readonly string[]): Promise<number> {
  const jsonRequested = args.includes("--json");
  let version = "unknown";
  try { version = packageVersion(); } catch { /* reported as unknown */ }
  try {
    return await runCommand(args, version);
  } catch (error) {
    const result = headlessEarlyResult("failed", HEADLESS_EXIT.uncertain, version,
      `ocx update --desktop stopped unexpectedly (${error instanceof Error ? error.message : String(error)}). Run 'ocx update --desktop --check' to see the current state.`,
      { reason: "internal" });
    print(result, jsonRequested && parseHeadlessArgs(args).ok);
    return result.exitCode;
  }
}
