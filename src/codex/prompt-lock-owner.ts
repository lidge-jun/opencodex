import { lstatSync, readFileSync, type BigIntStats, type Stats } from "node:fs";
import { resolveTrustedWindowsPowerShellExe, resolveTrustedWindowsRegExe } from "../lib/windows-elevation";
import { hostname } from "node:os";

import { ownerScope as currentOwnerScope, samePidSpace, selfHolderIdentity, startIdentityDiffers, type ProcessHolderIo } from "../lib/process-holder.mjs";
import { LockFileBusy, lockFileOperation } from "./prompt-lock-io";

export interface HostIdentity { hostname: string; machine: string }
/**
 * `startTime` and `ownerScope` are the owner's creation identity and PID space (src/lib/process-holder.mjs),
 * written from this version on; `processStart` stays for older readers.
 */
export interface OwnerEvidence { pid: number; host?: HostIdentity; processStart?: string; startTime?: string; ownerScope?: object }
export type LockStat = Stats | BigIntStats;
export interface OwnerDeps {
  isProcessAlive: (pid: number) => boolean | undefined;
  hostIdentity: () => HostIdentity | undefined;
  processStart: (pid: number) => string | undefined;
  lstat: (path: string) => LockStat;
  uid: () => number | undefined;
  platform: NodeJS.Platform;
  /** Process identity readers (procfs, scope) for owners that record their identity. */
  holder?: ProcessHolderIo;
}

function command(args: string[], timeoutMs: number): string | undefined {
  try {
    const result = Bun.spawnSync(args, { stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
    const value = result.stdout.toString().trim();
    return result.exitCode === 0 && value ? value : undefined;
  } catch { return undefined; }
}
const MACHINE_GUID_KEY = "HKLM\\SOFTWARE\\Microsoft\\Cryptography";
function parseMachineGuid(output: string | undefined): string | undefined {
  const lines = output?.trim().split(/\r?\n/);
  if (lines?.length !== 2 || lines[0]!.trim().toLowerCase() !== "hkey_local_machine\\software\\microsoft\\cryptography") return undefined;
  return /^[ \t]+MachineGuid[ \t]+REG_SZ[ \t]+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[ \t]*$/i.exec(lines[1]!)?.[1]?.toLowerCase();
}
/** One lazy identity cache per process; unavailable results are cached too. */
export function createOwnerIdentity({
  platform = process.platform, runCommand = command,
  powerShellExe = resolveTrustedWindowsPowerShellExe,
  regExe = resolveTrustedWindowsRegExe,
  readFile = (path: string) => readFileSync(path, "utf8"),
}: {
  platform?: NodeJS.Platform;
  runCommand?: (args: string[], timeoutMs: number) => string | undefined;
  powerShellExe?: () => string;
  regExe?: () => string;
  readFile?: (path: string) => string;
} = {}): Pick<OwnerDeps, "hostIdentity" | "processStart"> {
  let cachedHost: HostIdentity | undefined;
  let hostRead = false;
  function hostIdentity(): HostIdentity | undefined {
    if (hostRead) return cachedHost;
    hostRead = true;
    let machine: string | undefined;
    try {
      if (platform === "linux") {
        for (const path of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
          try {
            const value = readFile(path).trim();
            if (/^[0-9a-f]{32}$/i.test(value)) { machine = value.toLowerCase(); break; }
          } catch { /* Try the fallback machine-id file. */ }
        }
      }
      else if (platform === "darwin") machine = runCommand(["/usr/sbin/sysctl", "-n", "kern.bootsessionuuid"], 1_000);
      else if (platform === "win32") machine = parseMachineGuid(runCommand([regExe(), "query", MACHINE_GUID_KEY, "/v", "MachineGuid"], 3_000));
      if (machine) cachedHost = { hostname: hostname(), machine };
    } catch { /* Missing identity means no automatic takeover. */ }
    return cachedHost;
  }
  function probeProcessStart(pid: number): string | undefined {
    try {
      if (platform === "linux") {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      }
      if (platform === "darwin") return runCommand(["/bin/ps", "-p", String(pid), "-o", "lstart="], 1_000);
      if (platform === "win32") return runCommand([powerShellExe(), "-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`], 1_000);
    } catch { /* Unknown start identity never proves death. */ }
    return undefined;
  }
  let ownStartRead = false;
  let cachedOwnStart: string | undefined;
  function processStart(pid: number): string | undefined {
    // No spawn-free Windows start-time source is available here. Missing start
    // evidence disables only the PID-reuse check, never the live-PID veto.
    if (platform === "win32" && pid === process.pid) return undefined;
    if (pid !== process.pid) return probeProcessStart(pid);
    if (!ownStartRead) { ownStartRead = true; cachedOwnStart = probeProcessStart(pid); }
    return cachedOwnStart;
  }
  return { hostIdentity, processStart };
}
const identity = createOwnerIdentity();
export const ownerDefaults: OwnerDeps = {
  isProcessAlive(pid) {
    try { process.kill(pid, 0); return true; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ESRCH" ? false : code === "EPERM" ? true : undefined;
    }
  },
  // File IDs can exceed Number's exact range on Windows. Keep every bit for
  // the entry/parent witnesses used before destructive operations and retries.
  ...identity, lstat: path => lstatSync(path, { bigint: true }),
  uid: () => process.getuid?.(), platform: process.platform,
};
export function ownEvidence(deps: OwnerDeps): OwnerEvidence {
  let host: HostIdentity | undefined, start: string | undefined;
  try { host = deps.hostIdentity(); } catch { /* hostless */ }
  try { start = deps.processStart(process.pid); } catch { /* unknown */ }
  let identity: { startTime?: string; ownerScope?: object } = {};
  try { identity = selfHolderIdentity(deps.holder); } catch { /* recorded without identity: the older rule */ }
  return { pid: process.pid, ...(host ? { host } : {}), ...(start ? { processStart: start } : {}), ...identity };
}

/**
 * An owner that records its identity is dead only on positive evidence: its PID unused (ESRCH) or naming a
 * process with another creation identity, and only in the PID space the record proves. A live PID is no
 * longer a veto by itself, so a PID reused by an unrelated process stops holding the lock.
 */
function identifiedOwnerState(record: OwnerEvidence & { ownerScope: object }, deps: OwnerDeps): "dead" | "live" {
  const inPidSpace = samePidSpace(record.ownerScope, deps.holder?.ownScope ?? currentOwnerScope());
  const alive = deps.isProcessAlive(record.pid);
  if (alive === false) return inPidSpace ? "dead" : "live";
  if (alive === undefined) return "live";
  return inPidSpace && startIdentityDiffers(record.pid, record.startTime, deps.holder) ? "dead" : "live";
}

/**
 * Whether the record's PID is one of this machine. A small Linux container has no machine ID. When neither side knows one, the
 * same boot ID and PID namespace prove the same. The namespace alone does not: the initial one has the same number everywhere.
 * Other systems record only the host name, which two machines can share. One known side is not enough.
 */
function sameMachine(record: OwnerEvidence, host: HostIdentity | undefined, deps: OwnerDeps): boolean {
  if (host && record.host) return host.hostname === record.host.hostname && host.machine === record.host.machine;
  if (host || record.host || deps.platform !== "linux") return false;
  const own = deps.holder?.ownScope ?? currentOwnerScope(), recorded = record.ownerScope as { boot?: unknown } | undefined;
  return own.boot !== undefined && recorded?.boot === own.boot && samePidSpace(recorded, own);
}

export function ownerState(record: OwnerEvidence | null, deps: OwnerDeps): "dead" | "live" | "unsafe" {
  let host: HostIdentity | undefined;
  try { host = deps.hostIdentity(); } catch { return "unsafe"; }
  if (!record || (record.processStart !== undefined && (typeof record.processStart !== "string" || !record.processStart))
    || (record.startTime !== undefined && (typeof record.startTime !== "string" || !record.startTime || record.startTime.length > 80))
    || (record.ownerScope !== undefined && (typeof record.ownerScope !== "object" || record.ownerScope === null || Array.isArray(record.ownerScope)))
    || !Number.isSafeInteger(record.pid) || record.pid <= 0
    || !sameMachine(record, host, deps)) return "unsafe";
  try {
    if (record.ownerScope !== undefined) return identifiedOwnerState(record as OwnerEvidence & { ownerScope: object }, deps);
    // Probe another PID's start only when liveness permits a takeover decision.
    if (deps.isProcessAlive(record.pid) !== false) return "live";
    const start = record.processStart === undefined ? undefined : deps.processStart(record.pid);
    // A reused PID is not permission to remove another process's record.
    if (start !== undefined && start !== record.processStart) return "live";
    return deps.isProcessAlive(record.pid) === false ? "dead" : "live";
  } catch { return "live"; }
}
/** Type, no symlink, and current-user ownership on POSIX, judged on one captured observation. */
export function safeNamespaceStat(stat: LockStat, kind: "file" | "directory", deps: OwnerDeps): boolean {
  const uid = deps.uid();
  return !stat.isSymbolicLink() && (kind === "file" ? stat.isFile() : stat.isDirectory())
    && (deps.platform === "win32" || (uid !== undefined
      && stat.uid === (typeof stat.uid === "bigint" ? BigInt(uid) : uid)));
}
export function safeNamespace(path: string, kind: "file" | "directory", deps: OwnerDeps, missing = false): boolean {
  try {
    return safeNamespaceStat(lockFileOperation(() => deps.lstat(path), deps.platform), kind, deps);
  } catch (error) {
    if (error instanceof LockFileBusy) throw error;
    return missing && (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}
