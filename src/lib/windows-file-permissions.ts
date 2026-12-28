import { dlopen, ptr } from "bun:ffi";
import { win32 } from "node:path";
import { resolveTrustedWindowsSystemDirectory } from "./windows-elevation";

export interface WindowsPermissionEntry {
  readonly type: number;
  readonly flags: number;
  readonly mask: number;
  readonly sid: string;
}
export interface WindowsSecurityDescriptor {
  readonly ownerSid: string | null;
  readonly protected: boolean;
  readonly list: "missing" | "present";
  readonly entries: readonly WindowsPermissionEntry[];
}
export type WindowsPermissionRead = WindowsSecurityDescriptor | "unknown" | "unavailable";
export type WindowsPermissionReader = (path: string) => WindowsPermissionRead;
export interface WindowsPermissionJudgment {
  readonly state: "private" | "no-access" | "other" | "unknown";
  readonly ownerIsUser: boolean | "unknown";
}

/** Parse only ordinary allow and deny entries; other layouts require separate interpretation. */
export function parseWindowsSecurityDescriptor(bytes: Uint8Array): WindowsSecurityDescriptor | "unknown" {
  try {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const length = bytes.byteLength;
    const fits = (offset: number, size: number, end = length) =>
      offset >= 0 && size >= 0 && offset <= end && size <= end - offset;
    if (!fits(0, 20) || v.getUint8(0) !== 1) return "unknown";
    const control = v.getUint16(2, true);
    if (!(control & 0x8000)) return "unknown";
    const sid = (offset: number, end: number): { value: string; size: number } | null => {
      if (!fits(offset, 8, end) || v.getUint8(offset) !== 1) return null;
      const count = v.getUint8(offset + 1), size = 8 + count * 4;
      if (count > 15 || !fits(offset, size, end)) return null;
      let authority = 0n;
      for (let i = 0; i < 6; i++) authority = (authority << 8n) | BigInt(v.getUint8(offset + 2 + i));
      let value = `S-1-${authority}`;
      for (let i = 0; i < count; i++) value += `-${v.getUint32(offset + 8 + i * 4, true)}`;
      return { value, size };
    };
    const groupOffset = v.getUint32(8, true), saclOffset = v.getUint32(12, true);
    if (groupOffset && (groupOffset < 20 || !sid(groupOffset, length))) return "unknown";
    if (saclOffset) {
      if (!(control & 0x10) || saclOffset < 20 || !fits(saclOffset, 8)) return "unknown";
      const size = v.getUint16(saclOffset + 2, true), count = v.getUint16(saclOffset + 4, true);
      if (size < 8 || !fits(saclOffset, size)) return "unknown";
      let pos = saclOffset + 8;
      for (let i = 0; i < count; i++) {
        if (!fits(pos, 4, saclOffset + size)) return "unknown";
        const aceSize = v.getUint16(pos + 2, true);
        if (aceSize < 4 || aceSize % 4 || !fits(pos, aceSize, saclOffset + size)) return "unknown";
        pos += aceSize;
      }
    }
    const ownerOffset = v.getUint32(4, true);
    const owner = ownerOffset ? sid(ownerOffset, length) : null;
    if (ownerOffset && (ownerOffset < 20 || !owner)) return "unknown";
    const aclOffset = v.getUint32(16, true);
    const isPresent = !!(control & 4);
    if (!isPresent && aclOffset !== 0) return "unknown";
    // A null DACL has the same access meaning as an absent DACL.
    if (!isPresent || !aclOffset) return { ownerSid: owner?.value ?? null, protected: !!(control & 0x1000), list: "missing", entries: [] };
    if (aclOffset < 20 || !fits(aclOffset, 8)) return "unknown";
    const revision = v.getUint8(aclOffset), size = v.getUint16(aclOffset + 2, true);
    const count = v.getUint16(aclOffset + 4, true), end = aclOffset + size;
    if ((revision !== 2 && revision !== 4) || size < 8 || !fits(aclOffset, size)) return "unknown";
    const entries: WindowsPermissionEntry[] = [];
    let pos = aclOffset + 8;
    for (let i = 0; i < count; i++) {
      if (!fits(pos, 8, end)) return "unknown";
      const type = v.getUint8(pos), flags = v.getUint8(pos + 1), aceSize = v.getUint16(pos + 2, true);
      if ((type !== 0 && type !== 1) || aceSize < 16 || aceSize % 4 || !fits(pos, aceSize, end)) return "unknown";
      const principal = sid(pos + 8, pos + aceSize);
      if (!principal || principal.size + 8 !== aceSize) return "unknown";
      entries.push({ type, flags, mask: v.getUint32(pos + 4, true), sid: principal.value });
      pos += aceSize;
    }
    return { ownerSid: owner?.value ?? null, protected: !!(control & 0x1000), list: "present", entries };
  } catch { return "unknown"; }
}

/**
 * SYSTEM, Administrators and the logon session of the user. Windows gives them an entry on a new
 * file whose folder passes nothing on. The session's entry only allows reading and ends with it.
 */
function isDefaultEntry(entry: WindowsPermissionEntry): boolean {
  return entry.type === 0 && (entry.flags & 0x10) === 0 && (/^S-1-5-(?:18|32-544)$/i.test(entry.sid)
    || (/^S-1-5-5-\d+-\d+$/i.test(entry.sid) && (entry.mask & ~0x1200a9) === 0));
}

/**
 * Whether a private file lost the entry of its own user: nothing is left, or only the
 * default entries that the file has had since it was created. Any other entry, a deny entry and
 * anything the folder passes on may be somebody's decision and is no damage. Windows can store the
 * folder's entries without the inherited mark, so such a list must also be cut off from the folder,
 * as the permission steps leave it.
 */
export function windowsFileLostItsUserEntry(read: WindowsPermissionRead, userSid: string): boolean {
  if (typeof read === "string" || read.list !== "present") return false;
  const user = userSid.replace(/^\*/, "").toUpperCase();
  return read.entries.length === 0
    || (read.protected && read.entries.every(entry => isDefaultEntry(entry) && entry.sid.toUpperCase() !== user));
}

const BROAD_GROUP_SID = /^S-1-(?:1-0|5-11|5-32-545)$/;

/**
 * Whether the list itself keeps the user from the content, without administrator rights.
 *
 * Opening the file cannot answer that for an elevated process: it may pass because of its
 * privileges or an Administrators entry. Entries count in their order, as in Windows. An account
 * whose members are unknown here may include the user: what it allows may be his, and what it denies
 * proves nothing by itself. An Administrators entry only counts if the user always has those rights.
 */
export function windowsListRefusesUser(read: WindowsSecurityDescriptor, userSid: string, alwaysElevated: boolean): { read: boolean; write: boolean } {
  if (read.list === "missing") return { read: false, write: false };
  const user = userSid.replace(/^\*/, "").toUpperCase();
  const refuses = (bit: number, generic: number): boolean => {
    for (const entry of read.entries) {
      if ((entry.flags & 8) !== 0 || ((entry.mask & bit) === 0 && (entry.mask & (generic | 0x10000000)) === 0)) continue;
      const sid = entry.sid.toUpperCase(), allows = entry.type === 0;
      if (sid === user || BROAD_GROUP_SID.test(sid)) return !allows;
      // SYSTEM is somebody else, a session ends, and Administrators only helps an elevated process.
      if (sid === "S-1-5-18" || (allows && /^S-1-5-5-/.test(sid))) continue;
      if (allows && sid === "S-1-5-32-544" && !alwaysElevated) continue;
      if (allows) return false;
    }
    return true;
  };
  return { read: refuses(1, 0x80000000), write: refuses(2, 0x40000000) };
}

const SDDL_FLAGS: Readonly<Record<string, number>> = { OI: 1, CI: 2, NP: 4, IO: 8, ID: 0x10 };
const SDDL_RIGHTS: Readonly<Record<string, number>> = {
  GA: 0x10000000, GX: 0x20000000, GW: 0x40000000, GR: 0x80000000,
  FA: 0x1f01ff, FR: 0x120089, FW: 0x120116, FX: 0x1200a0,
  SD: 0x10000, RC: 0x20000, WD: 0x40000, WO: 0x80000,
  CC: 1, DC: 2, LC: 4, SW: 8, RP: 0x10, WP: 0x20, DT: 0x40, LO: 0x80, CR: 0x100,
};
const SDDL_SIDS: Readonly<Record<string, string>> = {
  WD: "S-1-1-0", AU: "S-1-5-11", SY: "S-1-5-18", BA: "S-1-5-32-544", BU: "S-1-5-32-545",
};

function sddlBits(value: string, names: Readonly<Record<string, number>>): number | null {
  if (/^0x[0-9a-f]{1,8}$/i.test(value)) return Number.parseInt(value, 16);
  if (value.length % 2 !== 0) return null;
  let bits = 0;
  for (let i = 0; i < value.length; i += 2) {
    const bit = names[value.slice(i, i + 2)];
    if (bit === undefined) return null;
    bits = (bits | bit) >>> 0;
  }
  return bits;
}

/**
 * Parse the permission list from the file "icacls <path> /save <file>" writes. It holds account
 * identifiers instead of names, so it does not depend on the language or console code page.
 * It has no owner. Conditional and object entries are "unknown", as in the binary parser.
 */
export function parseWindowsAclSddl(saved: string, userSid: string): WindowsSecurityDescriptor | "unknown" {
  const list = saved.replace(/^\uFEFF/, "").split(/\r?\n/).filter(line => line.startsWith("D:"));
  if (list.length !== 1) return "unknown";
  const match = /^D:((?:P|AR|AI)*)(NO_ACCESS_CONTROL)?((?:\([^()]*\))*)(?:S:.*)?\s*$/.exec(list[0]!);
  if (!match) return "unknown";
  const isProtected = /^(?:AR|AI)*P/.test(match[1]!);
  if (match[2]) return match[3] ? "unknown" : { ownerSid: null, protected: isProtected, list: "missing", entries: [] };
  const user = userSid.toUpperCase();
  const entries: WindowsPermissionEntry[] = [];
  for (const [, body] of match[3]!.matchAll(/\(([^()]*)\)/g)) {
    const parts = body!.split(";");
    if (parts.length !== 6 || parts[3] || parts[4] || (parts[0] !== "A" && parts[0] !== "D")) return "unknown";
    const flags = sddlBits(parts[1]!, SDDL_FLAGS), mask = sddlBits(parts[2]!, SDDL_RIGHTS);
    if (flags === null || mask === null || !parts[5]) return "unknown";
    // The built-in Administrator account is written as LA, without the machine part of its SID.
    const sid = parts[5] === "LA" && /^S-1-5-21-.*-500$/.test(user) ? user : SDDL_SIDS[parts[5]] ?? parts[5];
    entries.push({ type: parts[0] === "A" ? 0 : 1, flags, mask, sid });
  }
  return { ownerSid: null, protected: isProtected, list: "present", entries };
}

export function judgeWindowsFilePermissions(
  result: WindowsPermissionRead, userSid: string, kind: "file" | "folder", allowedSids: readonly string[] = [],
): WindowsPermissionJudgment {
  if (typeof result === "string") return { state: "unknown", ownerIsUser: "unknown" };
  const user = userSid.toUpperCase();
  const ownerIsUser = result.ownerSid === null ? "unknown" : result.ownerSid.toUpperCase() === user;
  if (result.list === "missing") return { state: "other", ownerIsUser };
  const allowed = new Set([user, ...allowedSids.map(s => s.toUpperCase())]);
  const applicable = result.entries.filter(entry => !(entry.flags & 8));
  // Group membership is not available here; any non-user allow may apply to the user.
  if (!applicable.some(entry => entry.type === 0 && entry.mask !== 0)) return { state: "no-access", ownerIsUser };
  const full = (mask: number) => !!(mask & 0x10000000) || (mask & 0x1f01ff) === 0x1f01ff;
  const userFull = applicable.some(entry => entry.type === 0 && entry.sid.toUpperCase() === user && full(entry.mask)
    && (kind === "file" || (entry.flags & 3) === 3));
  const clean = result.entries.every(entry => entry.type === 0 && allowed.has(entry.sid.toUpperCase()) && !(entry.flags & 0x10));
  return { state: result.protected && userFull && clean ? "private" : "other", ownerIsUser };
}

const MAX_DESCRIPTOR_BYTES = 1024 * 1024;
/** Reader injection permits deterministic tests without loading platform libraries. */
export function readWindowsFilePermissions(path: string, reader?: WindowsPermissionReader): WindowsPermissionRead {
  if (reader) { try { return reader(path); } catch { return "unknown"; } }
  if (process.platform !== "win32" || process.arch !== "x64") return "unavailable";
  try {
    if (!path || path.includes("\0")) return "unknown";
    const absolute = win32.toNamespacedPath(win32.resolve(path));
    const wide = new Uint16Array(absolute.length + 1);
    for (let i = 0; i < absolute.length; i++) wide[i] = absolute.charCodeAt(i);
    const lib = dlopen(win32.join(resolveTrustedWindowsSystemDirectory(), "advapi32.dll"), {
      GetFileSecurityW: { args: ["ptr", "u32", "ptr", "u32", "ptr"], returns: "i32" },
    });
    try {
      const needed = new Uint32Array(1);
      // The size query fails by design. A required size says it reached the file; the last error is
      // not read, because the runtime may make its own calls before a second symbol runs.
      if (lib.symbols.GetFileSecurityW(ptr(wide), 5, null, 0, ptr(needed)) !== 0
        || !needed[0] || needed[0] > MAX_DESCRIPTOR_BYTES) return "unknown";
      const bytes = new Uint8Array(needed[0]);
      if (!lib.symbols.GetFileSecurityW(ptr(wide), 5, ptr(bytes), bytes.length, ptr(needed)) || needed[0]! > bytes.length) return "unknown";
      return parseWindowsSecurityDescriptor(bytes.subarray(0, needed[0]));
    } finally { lib.close(); }
  } catch { return "unknown"; }
}
