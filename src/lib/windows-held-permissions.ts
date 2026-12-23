import { dlopen, ptr } from "bun:ffi";
import { win32 } from "node:path";
import { fixedBuffer } from "./fixed-buffer";
import { resolveTrustedWindowsSystemDirectory } from "./windows-elevation";
import { parseWindowsSecurityDescriptor, type WindowsPermissionRead } from "./windows-file-permissions";

const DRIVE_FIXED = 3, FILE_TYPE_DISK = 1;
const DIRECTORY = 0x10, REPARSE = 0x400;
const MAX_DESCRIPTOR_BYTES = 1024 * 1024;

/** The Windows calls of one read. Null stands for every failure. */
export interface WindowsHeldPermissionApi {
  driveType(root: string): number;
  /** Of the object at the path itself, also when that is a link. */
  attributes(path: string): number | null;
  /**
   * Opens a link itself and never what it leads to. Asks for the attributes and the permissions only, and only with
   * the rights that the list gives: a backup privilege of this process must not open what PowerShell could not.
   */
  open(path: string): bigint | null;
  fileType(handle: bigint): number;
  heldAttributes(handle: bigint): number | null;
  finalPath(handle: bigint): string | null;
  /** Copies owner and list into the buffer and returns the needed size, also when the buffer is too small. */
  security(handle: bigint, buffer: Uint8Array): { copied: boolean; needed: number };
  close(handle: bigint): void;
}

/** Names that Windows takes for a device in every folder, unless the path starts with \\?\. */
const DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(?:[. ]|$)/i;
/**
 * The names below the drive, or null for a path that two programs could take differently: a network share,
 * a stream, a device, or a name that ends with a dot or a space.
 */
export function plainWindowsDrivePath(path: string): { root: string; names: string[] } | null {
  const plain = path.startsWith("\\\\?\\") ? path.slice(4) : path;
  if (!/^[A-Za-z]:\\[^/:*?"<>|\u0000-\u001f]*$/.test(plain) || /\\\\|[. ](?:\\|$)/.test(plain)) return null;
  const names = plain.slice(3).split("\\").filter(name => name !== "");
  return names.some(name => DEVICE.test(name)) ? null : { root: plain.slice(0, 3), names };
}
const sameName = (left: string, right: string): boolean => {
  const fold = (text: string) => text.replace(/[A-Z]/g, letter => letter.toLowerCase());
  return fold(left) === fold(right);
};

/**
 * Reads owner and list of an object on a local fixed drive with no link on the way to it. "unknown" for everything
 * else, so that the caller asks PowerShell. The folders are looked at from the drive down before the object is opened,
 * so a link to a slow network share is not followed. All answers then come from one handle, whose final path has to be
 * the path that was asked for. So a folder that is replaced in between cannot lead the read to another object.
 * It looks at every folder once until forget() is called, which belongs before every pause between two reads.
 */
export interface WindowsHeldPermissionReader { read(path: string, directory: boolean): WindowsPermissionRead; forget(): void }
export function createWindowsHeldPermissionReader(api: WindowsHeldPermissionApi): WindowsHeldPermissionReader {
  const folders = new Map<string, boolean>();
  const once = (key: string, ask: () => boolean): boolean => {
    let answer = folders.get(key);
    if (answer === undefined) { answer = ask(); folders.set(key, answer); }
    return answer;
  };
  const read = (path: string, directory: boolean): WindowsPermissionRead => {
    const plain = plainWindowsDrivePath(path);
    // A closing backslash asks for a folder. PowerShell decides what it means after the name of a file.
    if (!plain || (!directory && path.endsWith("\\"))) return "unknown";
    let at = plain.root;
    // An unknown drive type, a network drive and a removable one count as not local.
    if (!once(at, () => api.driveType(at) === DRIVE_FIXED)) return "unknown";
    for (const name of plain.names.slice(0, -1)) {
      at += name;
      const folder = at;
      if (!once(folder, () => { const found = api.attributes("\\\\?\\" + folder); return found !== null && (found & (DIRECTORY | REPARSE)) === DIRECTORY; })) return "unknown";
      at += "\\";
    }
    const asked = plain.root + plain.names.join("\\"), handle = api.open("\\\\?\\" + asked);
    if (handle === null) return "unknown";
    try {
      const attributes = api.fileType(handle) === FILE_TYPE_DISK ? api.heldAttributes(handle) : null;
      if (attributes === null || (attributes & REPARSE) !== 0 || ((attributes & DIRECTORY) !== 0) !== directory) return "unknown";
      const final = api.finalPath(handle);
      if (final === null || !final.startsWith("\\\\?\\") || !sameName(final.slice(4), asked)) return "unknown";
      let bytes = new Uint8Array(4096), list = api.security(handle, bytes);
      if (!list.copied && list.needed > bytes.length && list.needed <= MAX_DESCRIPTOR_BYTES) {
        bytes = new Uint8Array(list.needed);
        list = api.security(handle, bytes);
      }
      return list.copied && list.needed > 0 && list.needed <= bytes.length ? parseWindowsSecurityDescriptor(bytes.subarray(0, list.needed)) : "unknown";
    } finally { api.close(handle); }
  };
  return { read, forget: () => { folders.clear(); } };
}

function loadApi(): WindowsHeldPermissionApi & { readonly held: object } {
  const system = resolveTrustedWindowsSystemDirectory();
  const advapi = dlopen(win32.join(system, "advapi32.dll"), {
    GetKernelObjectSecurity: { args: ["u64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
  });
  let kernel, nt;
  try {
    nt = dlopen(win32.join(system, "ntdll.dll"), {
      NtCreateFile: { args: ["ptr", "u32", "ptr", "ptr", "ptr", "u32", "u32", "u32", "u32", "ptr", "u32"], returns: "i32" },
    });
    kernel = dlopen(win32.join(system, "kernel32.dll"), {
      GetDriveTypeW: { args: ["ptr"], returns: "u32" },
      GetFileAttributesW: { args: ["ptr"], returns: "u32" },
      GetFileType: { args: ["u64"], returns: "u32" },
      GetFileInformationByHandleEx: { args: ["u64", "i32", "ptr", "u32"], returns: "i32" },
      GetFinalPathNameByHandleW: { args: ["u64", "ptr", "u32", "u32"], returns: "u32" },
      CloseHandle: { args: ["u64"], returns: "i32" },
    });
  } catch (error) { nt?.close(); advapi.close(); throw error; }
  const k = kernel.symbols, n = nt.symbols;
  // Windows gets raw addresses, which do not keep a buffer alive. So every buffer that is not used after its call
  // belongs to this object and lives as long as it does. The calls are synchronous, so one set is enough. Their
  // addresses are taken once, so none of them may move.
  const MAX_PATH_BYTES = 0xfffe;
  const held = { name: fixedBuffer(MAX_PATH_BYTES + 2), unicode: fixedBuffer(16), attributes: fixedBuffer(48),
    handle: fixedBuffer(8), status: fixedBuffer(16), finalName: fixedBuffer(32768 * 2) };
  const at = { name: ptr(held.name), unicode: ptr(held.unicode), attributes: ptr(held.attributes),
    handle: ptr(held.handle), status: ptr(held.status), finalName: ptr(held.finalName) };
  /** Puts the text with a closing zero into the held name. Returns its size in bytes, or null when it is too long. */
  const setName = (text: string): number | null => {
    const bytes = text.length * 2;
    if (bytes > MAX_PATH_BYTES - 2) return null;
    held.name.write(text, 0, "utf16le");
    held.name.writeUInt16LE(0, bytes);
    return bytes;
  };
  held.unicode.writeBigUInt64LE(BigInt(at.name), 8); // UNICODE_STRING.Buffer
  held.attributes.writeUInt32LE(48, 0); // OBJECT_ATTRIBUTES: its size, no root folder, the name, OBJ_CASE_INSENSITIVE.
  held.attributes.writeBigUInt64LE(BigInt(at.unicode), 16);
  held.attributes.writeUInt32LE(0x40, 24);
  return {
    // Looks unused, but must stay: it is all that keeps attributes and status alive while Windows uses their addresses.
    held,
    driveType: root => setName(root) === null ? 0 : k.GetDriveTypeW(at.name),
    attributes(path) {
      const found = setName(path) === null ? 0xffffffff : k.GetFileAttributesW(at.name) >>> 0;
      return found === 0xffffffff ? null : found;
    },
    open(path) {
      const bytes = setName("\\??\\" + path.slice(4));
      if (bytes === null) return null;
      held.unicode.writeUInt16LE(bytes, 0); held.unicode.writeUInt16LE(bytes + 2, 2);
      held.handle.writeBigUInt64LE(0n, 0);
      // SYNCHRONIZE, READ_CONTROL and FILE_READ_ATTRIBUTES, shared with everybody. FILE_OPEN with
      // FILE_SYNCHRONOUS_IO_NONALERT and FILE_OPEN_REPARSE_POINT, and without FILE_OPEN_FOR_BACKUP_INTENT.
      const result = n.NtCreateFile(at.handle, 0x120080, at.attributes, at.status, null, 0, 7, 1, 0x200020, null, 0);
      const handle = held.handle.readBigUInt64LE(0);
      return result < 0 || handle === 0n ? null : handle;
    },
    fileType: handle => k.GetFileType(handle),
    heldAttributes(handle) {
      const basic = Buffer.alloc(40); // FILE_BASIC_INFO: four times, then the attributes.
      return k.GetFileInformationByHandleEx(handle, 0, ptr(basic), basic.length) ? basic.readUInt32LE(32) : null;
    },
    finalPath(handle) {
      const length = k.GetFinalPathNameByHandleW(handle, at.finalName, 32768, 0);
      return length > 0 && length < 32768 ? held.finalName.toString("utf16le", 0, length * 2) : null;
    },
    security(handle, buffer) {
      const needed = new Uint32Array(1); // OWNER_SECURITY_INFORMATION and DACL_SECURITY_INFORMATION.
      const copied = advapi.symbols.GetKernelObjectSecurity(handle, 5, ptr(buffer), buffer.length, ptr(needed)) !== 0;
      return { copied, needed: needed[0]! };
    },
    close(handle) { k.CloseHandle(handle); },
  };
}

let api: WindowsHeldPermissionApi | null | undefined;
/** A new reader, or null where Windows x64 is missing or its libraries do not load. */
export function windowsHeldPermissionReader(): WindowsHeldPermissionReader | null {
  if (process.platform !== "win32" || process.arch !== "x64") return null;
  if (api === undefined) { try { api = loadApi(); } catch { api = null; } }
  return api && createWindowsHeldPermissionReader(api);
}
