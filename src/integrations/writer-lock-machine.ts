/**
 * Which machine a lock record comes from. A home can be shared by machines with the same host name, and a PID says something only
 * on its own machine. The ID stays the same after a restart, so a lock that a restart left behind can still be recovered.
 */
import { dlopen, ptr } from "bun:ffi";
import { createHash } from "node:crypto";
import { win32 } from "node:path";
import { ownerDefaults } from "../codex/prompt-lock-owner";
import { observeRecordedHolder, ownerScope, selfHolderIdentity, type ProcessHolderIo } from "../lib/process-holder.mjs";
import { resolveTrustedWindowsSystemDirectory } from "../lib/windows-elevation";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** int gethostuuid(uuid_t id, const struct timespec *wait). It stays the same after a restart, unlike the boot session ID. */
function darwinMachineId(): string | undefined {
  const lib = dlopen("/usr/lib/libSystem.B.dylib", { gethostuuid: { args: ["ptr", "ptr"], returns: "i32" } });
  try {
    const id = Buffer.alloc(16), wait = new BigInt64Array([1n, 0n]);
    if (lib.symbols.gethostuuid(ptr(id), ptr(wait)) !== 0 || id.every(byte => byte === 0)) return undefined;
    return id.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
  } finally { lib.close(); }
}

const HKEY_LOCAL_MACHINE = 0xffff_ffff_8000_0002n;
const RRF_RT_REG_SZ = 0x2;
const RRF_SUBKEY_WOW6464KEY = 0x1_0000;

/** MachineGuid from the registry. */
function windowsMachineId(): string | undefined {
  const wide = (text: string): Buffer => Buffer.from(`${text}\0`, "utf16le");
  const lib = dlopen(win32.join(resolveTrustedWindowsSystemDirectory(), "advapi32.dll"), {
    RegGetValueW: { args: ["u64", "ptr", "ptr", "u32", "ptr", "ptr", "ptr"], returns: "i32" },
  });
  try {
    const key = wide("SOFTWARE\\Microsoft\\Cryptography"), name = wide("MachineGuid"), value = Buffer.alloc(256), size = new Uint32Array([value.length]);
    if (lib.symbols.RegGetValueW(HKEY_LOCAL_MACHINE, ptr(key), ptr(name), RRF_RT_REG_SZ | RRF_SUBKEY_WOW6464KEY, null, ptr(value), ptr(size)) !== 0) return undefined;
    return value.toString("utf16le", 0, size[0]!).replace(/\0+$/, "").toLowerCase();
  } finally { lib.close(); }
}

let nativeId: string | undefined;

/** Asks the system directly: a program started for it could hang and hold up a server. A failure is not kept, so the next lock asks again. */
function machineId(): string | undefined {
  if (process.platform !== "darwin" && process.platform !== "win32") return ownerDefaults.hostIdentity()?.machine;
  if (nativeId === undefined) {
    const id = process.platform === "darwin" ? darwinMachineId() : windowsMachineId();
    if (id !== undefined && UUID.test(id)) nativeId = id;
  }
  return nativeId;
}

/** A digest, because the lock stands beside a file of another program. Null: it cannot be read. */
export function machineIdentity(): string | null {
  let id: string | undefined;
  try { id = machineId(); } catch { /* unknown */ }
  return id ? createHash("sha256").update(["opencodex-machine", process.platform, id].join("\0")).digest("hex").slice(0, 32) : null;
}

/**
 * Whether a record was certainly written on this machine: in this boot, which only Linux records, or under the same machine ID.
 * "machine" is missing in records up to 2.100.38. They keep the rule they were written for, which goes by the host name.
 */
export function writtenOnThisMachine(record: { machine?: unknown; pidSpace?: unknown }, own: string | null, holder?: ProcessHolderIo): boolean {
  if (record.machine === undefined) return true;
  const boot = (holder?.ownScope ?? ownerScope()).boot;
  if (boot !== undefined && (record.pidSpace as { boot?: unknown } | null)?.boot === boot) return true;
  return own !== null && record.machine === own;
}

/** The process that works on a change, as a recovery record names it. "machine" is missing in older records. */
export interface RecordedOwner { pid: number; startTime?: string; ownerScope?: object; machine?: string | null }

export function ownRecordedOwner(): RecordedOwner {
  const { ownerScope: scope, startTime } = selfHolderIdentity() as { ownerScope?: object; startTime?: string };
  return { pid: process.pid, startTime, ownerScope: scope, machine: machineIdentity() };
}

/**
 * Whether that process is gone. One on another machine is not ours to judge. When a machine is unknown the change counts as
 * interrupted, because a record decides only what is reported and what waits for a person. The lock keeps writers apart.
 */
export function recordedOwnerGone(owner: RecordedOwner, own = machineIdentity(), holder?: ProcessHolderIo): boolean {
  if (typeof owner.machine === "string" && own !== null && owner.machine !== own) return false;
  return observeRecordedHolder(owner, holder) === "gone";
}
