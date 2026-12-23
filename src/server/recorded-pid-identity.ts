/**
 * Positive evidence that a recorded owner PID now names a different process (#9230).
 *
 * The startup fence asks of each recorded PID whether the process at that number is still the owner the
 * record describes. `kill(pid, 0)` returning ESRCH answers "no". It cannot answer for a process this user
 * may not signal: after a reboot the number can belong to a root daemon, a thread of one, or a Windows
 * service host, and EPERM then stood in for "maybe the owner" for as long as that process lived, which for a
 * system daemon is until the next reboot recreates the same situation.
 *
 * Every rule describes the process holding that number in this PID space, so the caller asks only when the
 * record's `ownerScope` shows its PID was issued here (`sameRuntimePidSpace`): a record from another
 * node, pod or PID namespace names nothing here. Each rule then answers "no" as firmly as ESRCH does,
 * without signalling the process:
 *
 * 1. The record's creation identity (`RuntimePortState.startTime`, written by the owner about itself)
 *    differs from the current process at that PID. On Linux it carries the boot id, so a record from an
 *    earlier boot cannot describe any process in this one; within one boot the start tick in
 *    `/proc/<pid>/stat` differs. macOS reads `p_starttime` through the `kern.proc.pid` sysctl, which needs
 *    no privilege (`proc_pidinfo` refuses another user's process). Windows reads the creation time from the
 *    native handle, else the CIM process table, which reports it for processes whose command line it withholds.
 *    A PID names one process at a time and a creation time never changes, so a mismatch is proof.
 * 2. Linux structure: a `Tgid` other than the PID means the number is a thread of another process, while
 *    an owner records `process.pid`, a thread-group leader (a zombie leader keeps Tgid = PID); and the
 *    `PF_KTHREAD` flag marks a kernel thread, which is never OpenCodex.
 * 3. A readable command line that is not OpenCodex.
 *
 * An equal or unreadable value proves nothing, so the caller keeps refusing. None of this frees the home
 * from an owner running elsewhere: such an owner is invisible to local evidence, and the endpoint probe
 * remains the guard for it, as it already is after ESRCH.
 */
import { dlopen, ptr } from "bun:ffi";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { isOcxCommandLine, readProcessCommandLine } from "../config/process-state";
import { resolveTrustedWindowsPowerShellExe } from "../lib/windows-elevation";

export interface PidEvidenceIo {
  platform: NodeJS.Platform;
  /** A procfs file's text, or undefined when it cannot be read. */
  readProcFile: (path: string) => string | undefined;
  /** `darwin:<sec>:<usec>` creation identity of any process, or undefined. */
  readDarwinStart: (pid: number) => string | undefined;
  /** Creation time in epoch ms of any process within `timeoutMs`, or null when it cannot be read. */
  readWindowsCreationMs: (pid: number, timeoutMs: number) => Promise<number | null>;
  /** Fresh command line within the remaining budget; undefined or blank is unreadable, never foreign. */
  readCommandLine: (pid: number, remainingMs?: () => number) => string | undefined;
}

const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const LINUX_START = new RegExp(`^linux:(${UUID}):(0|[1-9]\\d{0,19})$`);
const LINUX_BOOT = new RegExp(`^${UUID}$`);
const DARWIN_START = /^darwin:[1-9]\d{0,19}:(?:0|[1-9]\d{0,5})$/;
const WIN32_START = /^win32:([1-9]\d{0,18})$/;
/** .NET ticks (100 ns since 0001-01-01) at the Unix epoch. */
const DOTNET_UNIX_EPOCH_TICKS = 621_355_968_000_000_000n;
const execFileAsync = promisify(execFile);
/** Get-CimInstance has been measured at 3.6-5.3 s on a busy machine (src/config/process-state.ts). */
const WINDOWS_CIM_TIMEOUT_MS = 8_000;
/** Native and CIM reads both truncate to the millisecond; allow one for rounding at the boundary. */
const WINDOWS_CREATION_TOLERANCE_MS = 1;
const PF_KTHREAD = 0x00200000n;

/** Fields after the parenthesised `comm` of `/proc/<pid>/stat`, whose name may contain spaces and ")". */
function linuxStatFields(pid: number, read: PidEvidenceIo["readProcFile"]): string[] | undefined {
  const stat = read(`/proc/${pid}/stat`);
  if (!stat?.startsWith(`${pid} (`)) return undefined;
  const end = stat.lastIndexOf(") ");
  if (end < 0) return undefined;
  const fields = stat.slice(end + 2).trim().split(/\s+/);
  return fields.length >= 20 ? fields : undefined;
}

function decimal(value: string | undefined): bigint | undefined {
  return value !== undefined && /^\d{1,20}$/.test(value) ? BigInt(value) : undefined;
}

function differentIncarnation(pid: number, recordedStart: unknown, io: PidEvidenceIo, remainingMs: () => number): boolean | Promise<boolean> {
  if (typeof recordedStart !== "string" || recordedStart.length > 80) return false;
  if (io.platform === "linux") {
    const recorded = LINUX_START.exec(recordedStart);
    if (!recorded) return false;
    const boot = io.readProcFile("/proc/sys/kernel/random/boot_id")?.trim();
    if (!boot || !LINUX_BOOT.test(boot)) return false;
    if (boot !== recorded[1]) return true;
    const ticks = decimal(linuxStatFields(pid, io.readProcFile)?.[19]);
    return ticks !== undefined && ticks !== BigInt(recorded[2]!);
  }
  if (io.platform === "darwin") {
    if (!DARWIN_START.test(recordedStart)) return false;
    const current = io.readDarwinStart(pid);
    return current !== undefined && DARWIN_START.test(current) && current !== recordedStart;
  }
  if (io.platform === "win32") {
    const recorded = WIN32_START.exec(recordedStart);
    if (!recorded) return false;
    const recordedMs = Number((BigInt(recorded[1]!) - DOTNET_UNIX_EPOCH_TICKS) / 10_000n);
    if (!Number.isSafeInteger(recordedMs) || recordedMs <= 0) return false;
    const budgetMs = Math.floor(Math.min(WINDOWS_CIM_TIMEOUT_MS, remainingMs()));
    if (!(budgetMs > 0)) return false;
    return io.readWindowsCreationMs(pid, budgetMs).then(
      current => current !== null && Number.isFinite(current) && Math.abs(current - recordedMs) > WINDOWS_CREATION_TOLERANCE_MS,
      () => false,
    );
  }
  return false;
}

function linuxForeignStructure(pid: number, read: PidEvidenceIo["readProcFile"]): boolean {
  const status = read(`/proc/${pid}/status`);
  const statusPid = decimal(/^Pid:\s+(\d+)\s*$/m.exec(status ?? "")?.[1]);
  const tgid = decimal(/^Tgid:\s+(\d+)\s*$/m.exec(status ?? "")?.[1]);
  if (statusPid === BigInt(pid) && tgid !== undefined && tgid > 0n && tgid !== statusPid) return true;
  const flags = decimal(linuxStatFields(pid, read)?.[6]);
  return flags !== undefined && (flags & PF_KTHREAD) !== 0n;
}

/**
 * True only on positive evidence that `pid` no longer names the recorded owner. `recordedStart` is the
 * record's own `startTime` and must be passed only for the PID that same record names, and only when
 * that PID was issued in this PID space. `remainingMs` bounds the one slow read (Windows CIM).
 */
export async function recordedPidIsForeign(
  pid: number,
  recordedStart: unknown,
  evidence: Partial<PidEvidenceIo> = {},
  remainingMs: () => number = () => Infinity,
): Promise<boolean> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  const io: PidEvidenceIo = { ...defaultPidEvidence, ...evidence };
  try {
    if (await differentIncarnation(pid, recordedStart, io, remainingMs)) return true;
    if (io.platform === "linux" && linuxForeignStructure(pid, io.readProcFile)) return true;
    const commandLine = io.readCommandLine(pid, remainingMs);
    return commandLine !== undefined && commandLine.trim() !== "" && !isOcxCommandLine(commandLine);
  } catch {
    return false;
  }
}

function readProcFileDefault(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); } catch { return undefined; }
}

/**
 * `darwin:<sec>:<usec>` for any process, in the format `readClientStopProcessStart` records for the owner.
 * `struct kinfo_proc` from the CTL_KERN / KERN_PROC / KERN_PROC_PID sysctl: `kp_proc.p_starttime` is the
 * first field (tv_sec int64, tv_usec int32) and `p_pid` sits at offset 40, on arm64 and x86_64 alike.
 */
export function readDarwinProcessStart(pid: number): string | undefined {
  if (process.platform !== "darwin" || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return undefined;
  try {
    const lib = dlopen("/usr/lib/libSystem.B.dylib", {
      sysctl: { args: ["ptr", "u32", "ptr", "ptr", "ptr", "u64"], returns: "i32" },
    });
    try {
      const mib = new Int32Array([1, 14, 1, pid]);
      const info = Buffer.alloc(1024);
      const size = new BigUint64Array([BigInt(info.length)]);
      if (lib.symbols.sysctl(ptr(mib), mib.length, ptr(info), ptr(size), null, 0n) !== 0 || size[0] !== 648n) return undefined;
      if (info.readInt32LE(40) !== pid) return undefined;
      const seconds = info.readBigInt64LE(0);
      const micros = info.readInt32LE(8);
      return seconds > 0n && micros >= 0 && micros < 1_000_000 ? `darwin:${seconds}:${micros}` : undefined;
    } finally { lib.close(); }
  } catch {
    return undefined;
  }
}

/** Native handle read first; the CIM table reports creation times for processes the handle cannot open. */
async function readWindowsCreationMsDefault(pid: number, timeoutMs: number): Promise<number | null> {
  if (process.platform !== "win32" || !Number.isInteger(pid) || pid <= 0 || pid > 0xffff_ffff) return null;
  try {
    const { windowsProcessNative } = await import("../service/windows-process-native");
    const native = windowsProcessNative()?.creationTime(pid) ?? null;
    if (native !== null) return native;
  } catch { /* fall through to CIM */ }
  try {
    const { stdout } = await execFileAsync(resolveTrustedWindowsPowerShellExe(), [
      "-NoProfile", "-NoLogo", "-NonInteractive", "-Command",
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"; if ($p -and $p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString('o') }`,
    ], { encoding: "utf8", timeout: timeoutMs, windowsHide: true });
    const created = Date.parse(stdout.trim());
    return Number.isFinite(created) && created > 0 ? created : null;
  } catch {
    return null;
  }
}

const defaultPidEvidence: PidEvidenceIo = {
  platform: process.platform,
  readProcFile: readProcFileDefault,
  readDarwinStart: readDarwinProcessStart,
  readWindowsCreationMs: readWindowsCreationMsDefault,
  readCommandLine: (pid, remainingMs) => readProcessCommandLine(pid, remainingMs),
};
