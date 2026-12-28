/**
 * Who holds a recorded PID, across process lifetimes (#9230).
 *
 * Lock files and runtime records name their owner by PID. A PID outlives nothing: once the owner exits,
 * the number can be handed to any process, including one this user may not signal (EPERM). One rule for
 * every such record: the holder is gone only on positive evidence — the PID is unused (ESRCH), or it now
 * names a process whose creation identity differs from the one the owner recorded about itself — and only
 * when the record proves its PID was issued in the PID space this process inspects. EPERM is never
 * "gone", and anything that cannot be read keeps the hold.
 *
 * Plain ESM with no TypeScript or Bun-only static imports: the ownership lease and the update marker also
 * run under Node during an npm update. Under Node only Linux identity is readable (procfs); elsewhere the
 * creation identity is unreadable there, which keeps the hold.
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readlinkSync } from "node:fs";
import { hostname } from "node:os";

function scopeDigest(...parts) {
  return createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 32);
}

/**
 * The initial PID namespace, which the kernel numbers with the fixed inode PROC_PID_INIT_INO (0xEFFFFFFC)
 * on every boot and machine, so equal values across boots both mean "the host itself". Every other
 * namespace inode is allocated dynamically and repeats across boots and machines.
 */
export const INIT_PID_NAMESPACE_SCOPE = scopeDigest("pid", "pid:[4026531836]");

/**
 * The `upperdir` of the overlay mounted at `/` when it names a randomly identified writable layer (a
 * `/<64 hex>/` path segment): a container's own layer, unique across machines. The last root mount wins,
 * as it is the one visible. Any other root filesystem yields nothing.
 */
export function rootOverlayUpperdirFromMountinfo(mountinfo) {
  let upperdir;
  for (const line of mountinfo.split("\n")) {
    const separator = line.indexOf(" - ");
    if (separator < 0) continue;
    const fields = line.slice(0, separator).split(" ");
    if (fields[4] !== "/") continue;
    const [fstype, , superOptions = ""] = line.slice(separator + 3).split(" ");
    const match = fstype === "overlay" ? /(?:^|,)upperdir=([^,]+)/.exec(superOptions) : null;
    upperdir = match && /\/[0-9a-f]{64}\//.test(match[1]) ? match[1] : undefined;
  }
  return upperdir;
}

function readOptional(read) {
  try { return read(); } catch { return undefined; }
}

/** Where this process runs, as digests that store none of their inputs (see src/config/process-state.ts). */
export function computeOwnerScope() {
  if (process.platform !== "linux") return { host: scopeDigest(process.platform, hostname()) };
  const boot = readOptional(() => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim());
  const network = readOptional(() => readlinkSync("/proc/self/ns/net"));
  const pidNamespace = readOptional(() => readlinkSync("/proc/self/ns/pid"));
  const container = readOptional(() => rootOverlayUpperdirFromMountinfo(readFileSync("/proc/self/mountinfo", "utf8")) ?? "");
  const scope = { host: scopeDigest("linux", hostname()) };
  if (boot && /^[0-9a-f-]{36}$/.test(boot) && network && /^net:\[\d+\]$/.test(network)) {
    scope.boot = scopeDigest("boot", boot);
    scope.network = scopeDigest("net", network);
  }
  if (container) scope.container = scopeDigest("container", container);
  if (!scope.network && !scope.container) return { host: scopeDigest("unverifiable", randomUUID()) };
  if (pidNamespace && /^pid:\[\d+\]$/.test(pidNamespace)) scope.pidNamespace = scopeDigest("pid", pidNamespace);
  return scope;
}

let cachedOwnerScope;
export function ownerScope() {
  cachedOwnerScope ??= computeOwnerScope();
  return cachedOwnerScope;
}

/**
 * Whether a recorded owner scope proves the record's PID was issued in the PID space `own` inspects.
 * Elsewhere than Linux the PID space is the whole machine and the host suffices. On Linux the PID
 * namespace must match, and within the same boot unless it is the initial namespace. A network namespace
 * or container layer alone is not enough (host-network containers number their own processes; #8552).
 * Absent, malformed or partial scopes are "no".
 */
export function samePidSpace(recorded, own) {
  if (!recorded || typeof recorded !== "object" || Array.isArray(recorded)) return false;
  if (typeof recorded.host !== "string" || recorded.host !== own.host) return false;
  if (own.network === undefined && own.container === undefined) {
    return recorded.boot === undefined && recorded.network === undefined && recorded.container === undefined
      && recorded.pidNamespace === undefined;
  }
  if (own.pidNamespace === undefined || recorded.pidNamespace !== own.pidNamespace) return false;
  return own.pidNamespace === INIT_PID_NAMESPACE_SCOPE || (own.boot !== undefined && recorded.boot === own.boot);
}

const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const LINUX_START = new RegExp(`^linux:(${UUID}):(0|[1-9]\\d{0,19})$`);
const DARWIN_START = /^darwin:[1-9]\d{0,19}:(?:0|[1-9]\d{0,5})$/;
const WIN32_START = /^win32:([1-9]\d{0,18})$/;
const DOTNET_UNIX_EPOCH_TICKS = 621_355_968_000_000_000n;

function readProcFileDefault(path) {
  try { return readFileSync(path, "utf8"); } catch { return undefined; }
}

/**
 * Native creation-identity readers registered by a Bun composition root (src/lib/process-holder-native.ts).
 * A packaged executable cannot resolve the relative source paths of the fallback below, so its readers come
 * from here; the fallback serves source runs that did not import the registration.
 */
let nativeReaders = {};

/** Register native readers; returns a function restoring the previous ones. */
export function registerNativeIdentityReaders(readers) {
  const previous = nativeReaders;
  nativeReaders = { ...nativeReaders, ...readers };
  return () => { nativeReaders = previous; };
}

/** Bun's synchronous loader, absent under Node. */
function bunRequire() {
  const load = typeof globalThis.Bun === "object" ? import.meta.require : undefined;
  return typeof load === "function" ? load : undefined;
}

function readDarwinStartDefault(pid) {
  if (nativeReaders.readDarwinStart) return nativeReaders.readDarwinStart(pid);
  const load = bunRequire();
  if (!load) return undefined;
  try {
    return load("../server/recorded-pid-identity.ts").readDarwinProcessStart(pid);
  } catch {
    return undefined;
  }
}

function windowsNative() {
  if (nativeReaders.windowsNative) return nativeReaders.windowsNative() ?? undefined;
  const load = bunRequire();
  if (!load) return undefined;
  try { return load("../service/windows-process-native.ts").windowsOwnedProcessNative() ?? undefined; } catch { return undefined; }
}

function linuxStart(pid, read) {
  const stat = read(`/proc/${pid}/stat`);
  if (!stat?.startsWith(`${pid} (`)) return undefined;
  const end = stat.lastIndexOf(") ");
  const ticks = end < 0 ? undefined : stat.slice(end + 2).trim().split(/\s+/)[19];
  const boot = read("/proc/sys/kernel/random/boot_id")?.trim();
  return ticks && /^\d{1,20}$/.test(ticks) && boot && new RegExp(`^${UUID}$`).test(boot) ? `linux:${boot}:${ticks}` : undefined;
}

/**
 * A same-user process's creation identity, in the format recorded by every owner: `linux:<boot_id>:<ticks>`,
 * `darwin:<sec>:<usec>`, `win32:<.NET ticks>`. Undefined where it cannot be read (macOS and Windows under
 * Node), in which case a record carries none and only ESRCH can release it.
 */
export function startIdentityOf(pid, io = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  const platform = io.platform ?? process.platform;
  try {
    if (platform === "linux") return linuxStart(pid, io.readProcFile ?? readProcFileDefault);
    if (platform === "darwin") return (io.readDarwinStart ?? readDarwinStartDefault)(pid);
    if (platform === "win32") {
      const ticks = (io.readWindowsTicks ?? (candidate => windowsNative()?.sameUserIdentity(candidate)?.ticks))(pid);
      return typeof ticks === "bigint" && ticks > 0n ? `win32:${ticks}` : undefined;
    }
  } catch { /* unreadable */ }
  return undefined;
}

/** This process's creation identity (see {@link startIdentityOf}). */
export function selfStartIdentity(io = {}) {
  return startIdentityOf(process.pid, io);
}

/**
 * The scope an owner stamps when its own PID space cannot be proven. It matches no reader, so a record
 * carrying it is never released by ESRCH or a differing identity: it is held until its owner removes it,
 * or until someone removes the file by hand. It is distinct from an absent scope, which only records
 * written before owner identities existed have.
 */
export const UNPROVABLE_OWNER_SCOPE = Object.freeze({ unprovable: true });

/**
 * `own` when a later reader can recognise it as its own PID space, else undefined. The scope must match
 * itself under {@link samePidSpace}, and on Linux it must carry a PID namespace: the per-process
 * "unverifiable" fallback (no readable boot, network or container evidence), a scope without a readable PID
 * namespace, and a non-initial PID namespace without a readable boot match no reader.
 */
export function provableOwnerScope(own = ownerScope(), platform = process.platform) {
  if (platform === "linux" && own.pidNamespace === undefined) return undefined;
  return samePidSpace(own, own) ? own : undefined;
}

/**
 * The fields an owner stamps into its record so a later reader can tell its PID's next holder apart:
 * its scope when provable, with its creation identity when readable. A scoped record without a creation
 * identity is released only by ESRCH in its own PID space. When the scope is not provable the record gets
 * {@link UNPROVABLE_OWNER_SCOPE}: no local evidence can then tell PID spaces apart, so the hold is kept
 * rather than released on an ESRCH that may come from another PID namespace sharing the home.
 */
export function selfHolderIdentity(io = {}) {
  const scope = provableOwnerScope(io.ownScope ?? ownerScope(), io.platform ?? process.platform);
  if (!scope) return { ownerScope: UNPROVABLE_OWNER_SCOPE };
  const startTime = selfStartIdentity(io);
  return { ...(startTime ? { startTime } : {}), ownerScope: scope };
}

/**
 * True only on positive evidence that `pid` names a process other than the one whose creation identity is
 * `recordedStart`. Equal, malformed, foreign-platform or unreadable values are false.
 */
export function startIdentityDiffers(pid, recordedStart, io = {}) {
  if (typeof recordedStart !== "string" || recordedStart.length > 80) return false;
  const platform = io.platform ?? process.platform;
  try {
    if (platform === "linux") {
      const recorded = LINUX_START.exec(recordedStart);
      if (!recorded) return false;
      const read = io.readProcFile ?? readProcFileDefault;
      const boot = read("/proc/sys/kernel/random/boot_id")?.trim();
      if (!boot || !new RegExp(`^${UUID}$`).test(boot)) return false;
      if (boot !== recorded[1]) return true;
      const current = linuxStart(pid, read);
      return current !== undefined && current !== recordedStart;
    }
    if (platform === "darwin") {
      if (!DARWIN_START.test(recordedStart)) return false;
      const current = (io.readDarwinStart ?? readDarwinStartDefault)(pid);
      return typeof current === "string" && DARWIN_START.test(current) && current !== recordedStart;
    }
    if (platform === "win32") {
      const recorded = WIN32_START.exec(recordedStart);
      if (!recorded) return false;
      const recordedMs = Number((BigInt(recorded[1]) - DOTNET_UNIX_EPOCH_TICKS) / 10_000n);
      const current = (io.readWindowsCreationMs ?? (candidate => windowsNative()?.creationTime(candidate) ?? null))(pid);
      return typeof current === "number" && Number.isFinite(current) && Math.abs(current - recordedMs) > 1;
    }
  } catch { /* unreadable */ }
  return false;
}

/**
 * One observation of a recorded holder: "gone" only on positive evidence, "alive" when the PID answers
 * (EPERM included) and nothing proves it is another process, "unknown" otherwise. Callers hold on
 * anything but "gone".
 *
 * A record without `ownerScope` (written before this rule) is released by ESRCH alone, as before. A record
 * with one is judged only in its own PID space: elsewhere neither ESRCH nor a start time says anything.
 */
export function observeRecordedHolder(holder, io = {}) {
  const pid = holder?.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0) return "unknown";
  const scoped = holder.ownerScope !== undefined && holder.ownerScope !== null;
  const inPidSpace = scoped && samePidSpace(holder.ownerScope, io.ownScope ?? ownerScope());
  let signal;
  try {
    (io.kill ?? process.kill.bind(process))(pid, 0);
    signal = "alive";
  } catch (error) {
    const code = error?.code;
    signal = code === "ESRCH" ? "gone" : code === "EPERM" ? "alive" : "unknown";
  }
  if (signal === "gone") return !scoped || inPidSpace ? "gone" : "unknown";
  if (signal === "unknown") return "unknown";
  return inPidSpace && startIdentityDiffers(pid, holder.startTime, io) ? "gone" : "alive";
}

/**
 * The kernel's word alone, for a bare PID with no recorded identity: false only for a valid PID the kernel
 * reports does not exist (ESRCH). EPERM and every other error may be a live process. A PID that is not a
 * positive integer names no single process and is never signalled (0 and negatives address groups), and
 * one beyond the 32-bit range no process can hold, which kill(2) cannot even be asked about.
 */
export function holderPidMayBeAlive(pid, io = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try {
    (io.kill ?? process.kill.bind(process))(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}
