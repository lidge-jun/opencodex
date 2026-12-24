import { ptr, type Pointer } from "bun:ffi";
import { fixedBuffer } from "../lib/fixed-buffer";

/** The statuses that decide something. Every other one, also "path not found" and "access denied", leaves the question open. */
export const NT_STATUS = Object.freeze({ success: 0, nameNotFound: 0xc0000034, nameExists: 0xc0000035, unknownProcess: 0xc000000b });
export const statusText = (status: number): string => "0x" + status.toString(16).padStart(8, "0");

/**
 * The native path of the Job of a Codex update. In every session kernel32 finds the names that start with "Global" in
 * the folder BaseNamedObjects, so both spellings lead to the same Job. Released versions use the one of kernel32.
 */
export function nativeCodexCliJobPath(jobName: string): string {
  const name = /^Global\\(ocx-cli-[0-9a-f-]{36})$/.exec(jobName)?.[1];
  if (!name) throw new Error("windows_job_name");
  return "\\BaseNamedObjects\\" + name;
}

// OBJECT_ATTRIBUTES holds raw addresses, which keep no buffer alive. So every buffer of a call stays in here until it is over.
const usedByWindows = new Set<Buffer>();
/**
 * One call of ntdll that creates or opens an object and returns its status itself. GetLastError would be a second call,
 * and Bun can make a Windows call of its own in between. Without OBJ_OPENIF an existing name is refused and never opened,
 * and without OBJ_INHERIT no child gets the handle. "extra" are further buffers whose address the call gets.
 */
export function openNtObject(path: string | null, descriptor: bigint, extra: readonly Buffer[],
  call: (handle: Pointer, attributes: Pointer) => number): { status: number; handle: bigint } {
  const handle = fixedBuffer(8), attributes = fixedBuffer(48), used = [handle, attributes, ...extra];
  attributes.writeUInt32LE(48, 0);
  if (path !== null) {
    const text = Buffer.from(path, "utf16le"), name = fixedBuffer(text.length + 2), unicode = fixedBuffer(16);
    text.copy(name);
    unicode.writeUInt16LE(text.length, 0); unicode.writeUInt16LE(name.length, 2); unicode.writeBigUInt64LE(BigInt(ptr(name)), 8);
    attributes.writeBigUInt64LE(BigInt(ptr(unicode)), 16);
    used.push(name, unicode);
  }
  attributes.writeBigUInt64LE(descriptor, 32);
  for (const buffer of used) usedByWindows.add(buffer);
  try {
    const status = Number(call(ptr(handle), ptr(attributes))) >>> 0;
    return { status, handle: handle.readBigUInt64LE(0) };
  } finally { for (const buffer of used) usedByWindows.delete(buffer); }
}
