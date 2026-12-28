/**
 * `home-lease.json`: who holds the home lease, for people and tools.
 *
 * It describes; it never decides. The lock in `home-lease.sqlite` does (src/runtime/home-lease.ts).
 * The file can be missing, torn, edited or left behind by a crash, so every reader treats an
 * unreadable one as "unknown holder" and never as "no holder".
 */
import { closeSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { packageVersion } from "../lib/package-version";
import { observeRecordedHolder, ownerScope, samePidSpace, selfHolderIdentity, startIdentityOf } from "../lib/process-holder.mjs";
import { renameAtomicFile } from "../lib/windows-atomic-replace";
import { STATE_STORE_FORMATS } from "../state/formats";
import { isHomeId } from "../state/home-id";

export const HOME_LEASE_DESCRIPTOR_FILENAME = "home-lease.json";
/** Only the lock holder writes the descriptor, so one fixed temporary name is enough. */
export const HOME_LEASE_DESCRIPTOR_TEMP_FILENAME = "home-lease.json.tmp";
const DESCRIPTOR_MAX_BYTES = 16 * 1024;
export const HOME_LOCK_UNSUPPORTED = "home-lock-unsupported";

export type HomeLeaseRole = "server" | "cli";

/** The process that took the lease, in the terms src/lib/process-holder.mjs compares. */
export interface HomeLeaseHolder {
  readonly role: HomeLeaseRole;
  readonly engine: string;
  readonly pid: number;
  /** OS creation identity of `pid`; null where it cannot be read. */
  readonly startId: string | null;
  /** The OS boot id on Linux. Null elsewhere, where `startId` is an absolute time already. */
  readonly bootId: string | null;
  /** The PID space `pid` was issued in, as digests. A PID says nothing outside it. */
  readonly ownerScope: unknown;
}

export interface HomeLeaseDescriptor extends HomeLeaseHolder {
  readonly schema: 1;
  readonly homeId: string;
  readonly version: string;
  /** Null while builds do not embed their source commit. */
  readonly buildSha: string | null;
  readonly writerEpoch: number;
  readonly stateRead: Readonly<Record<string, readonly [number, number]>>;
  /** Present only when this filesystem cannot lock, so another engine must not take the home over. */
  readonly engineSwitchBlocked?: typeof HOME_LOCK_UNSUPPORTED;
  /** The named process gave the home up. Kept only where locks do not work: nothing else records its epoch. */
  readonly released?: boolean;
}

/** The stores another engine must be able to read before it may take this home over. */
const SHARED_STORES: readonly string[] = ["config", "auth"];

/**
 * Oldest and newest on-disk format this build reads, per shared store. The newest is the one it writes
 * (src/state/formats.ts). Startup migrates every earlier layout of these two files, so the oldest is 1.
 */
export function supportedStateFormats(): Readonly<Record<string, readonly [number, number]>> {
  return Object.fromEntries(STATE_STORE_FORMATS
    .filter(({ id }) => SHARED_STORES.includes(id))
    .map(({ id, format }) => [id, [1, format]] as const));
}

function currentBootId(): string | null {
  if (process.platform !== "linux") return null;
  try { return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null; } catch { return null; }
}

export function currentHolder(role: HomeLeaseRole): HomeLeaseHolder {
  const identity = selfHolderIdentity();
  return {
    role, engine: "ts", pid: process.pid, startId: identity.startTime ?? null,
    bootId: currentBootId(), ownerScope: identity.ownerScope,
  };
}

export function describeHolder(
  holder: HomeLeaseHolder, homeId: string, writerEpoch: number, lockUnsupported: boolean,
): HomeLeaseDescriptor {
  return {
    schema: 1, homeId, role: holder.role, engine: holder.engine, version: packageVersion(), buildSha: null,
    bootId: holder.bootId, pid: holder.pid, startId: holder.startId, writerEpoch,
    stateRead: supportedStateFormats(), ownerScope: holder.ownerScope,
    ...(lockUnsupported ? { engineSwitchBlocked: HOME_LOCK_UNSUPPORTED } : {}),
  };
}

/** The largest valid epoch can be read, but cannot be succeeded. */
export function isWriterEpoch(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0 && (value as number) < 2 ** 48;
}

export function nextWriterEpoch(...previous: number[]): number {
  const next = Math.max(...previous) + 1;
  if (!isWriterEpoch(next)) throw new RangeError("The home writer epoch has reached its limit.");
  return next;
}

export function parseHolder(value: unknown): HomeLeaseHolder | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const holder = value as Record<string, unknown>;
  if (holder.role !== "server" && holder.role !== "cli") return null;
  if (typeof holder.engine !== "string" || !holder.engine) return null;
  if (!Number.isSafeInteger(holder.pid) || (holder.pid as number) <= 0) return null;
  return {
    role: holder.role, engine: holder.engine, pid: holder.pid as number,
    startId: typeof holder.startId === "string" ? holder.startId : null,
    bootId: typeof holder.bootId === "string" ? holder.bootId : null,
    ownerScope: holder.ownerScope,
  };
}

/** The descriptor in `home`, or null when it is missing, oversized, not a file or not well formed. */
export function readHomeLeaseDescriptor(home: string): HomeLeaseDescriptor | null {
  try {
    const path = join(home, HOME_LEASE_DESCRIPTOR_FILENAME);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > DESCRIPTOR_MAX_BYTES) return null;
    const value = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const holder = parseHolder(value);
    if (!holder || value.schema !== 1 || !isHomeId(value.homeId) || !isWriterEpoch(value.writerEpoch)) return null;
    return { ...(value as unknown as HomeLeaseDescriptor), ...holder };
  } catch {
    return null;
  }
}

/** Identity of the descriptor file's current contents, or null when there is none. */
export function descriptorSignature(home: string): string | null {
  try {
    const stat = lstatSync(join(home, HOME_LEASE_DESCRIPTOR_FILENAME), { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return null;
  }
}

function unlinkIfPresent(path: string): void {
  try { unlinkSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Replace the descriptor in one rename. The caller holds the lease. */
export function writeHomeLeaseDescriptor(home: string, descriptor: HomeLeaseDescriptor): void {
  const temp = join(home, HOME_LEASE_DESCRIPTOR_TEMP_FILENAME);
  unlinkIfPresent(temp);
  const file = openSync(temp, "wx", 0o600);
  try { writeFileSync(file, `${JSON.stringify(descriptor, null, 2)}\n`, "utf8"); }
  finally { closeSync(file); }
  try { renameAtomicFile(temp, join(home, HOME_LEASE_DESCRIPTOR_FILENAME)); }
  catch (error) { try { unlinkIfPresent(temp); } catch { /* keep the rename failure */ } throw error; }
}

export function removeHomeLeaseDescriptor(home: string): void {
  unlinkIfPresent(join(home, HOME_LEASE_DESCRIPTOR_FILENAME));
}

export function sameHolder(left: HomeLeaseHolder, right: HomeLeaseHolder): boolean {
  return left.pid === right.pid && left.startId === right.startId && left.bootId === right.bootId;
}

/** An exited process whose parent has not collected it still answers signals but can never write again. */
function isDefunct(pid: number): boolean {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return /^[ZX]/.test(stat.slice(stat.lastIndexOf(") ") + 2));
    }
    if (process.platform === "darwin") {
      return Bun.spawnSync(["/bin/ps", "-o", "stat=", "-p", String(pid)], { stderr: "ignore" }).stdout.toString().trim().startsWith("Z");
    }
  } catch { /* unreadable: not proven defunct */ }
  return false;
}

/**
 * What the OS says about a recorded holder.
 *
 * - `exited`: the PID is unused, belongs to a process with another start identity, or gave the home up.
 * - `running`: the same process, proven by PID and start identity in this PID space.
 * - `unknown`: neither can be shown, for example for a holder in another container.
 */
export function observeHolder(holder: HomeLeaseHolder & Pick<HomeLeaseDescriptor, "released">): "running" | "exited" | "unknown" {
  if (holder.released === true) return "exited";
  const observed = observeRecordedHolder({ pid: holder.pid, startTime: holder.startId, ownerScope: holder.ownerScope });
  if (observed === "gone") return "exited";
  if (observed !== "alive" || holder.startId === null || !samePidSpace(holder.ownerScope, ownerScope())) return "unknown";
  if (startIdentityOf(holder.pid) !== holder.startId) return "unknown";
  return isDefunct(holder.pid) ? "exited" : "running";
}
