import { join } from "node:path";
import type { Library, Symbols } from "bun:ffi";
import * as recoveryFfi from "bun:ffi";
import { assertNotRealHomeUnderTest } from "../lib/test-home-guard";
import { windowsCanonicalPathMatches } from "./windows-installation-files";

// The native layouts here require the x64 ABI.
const KERNEL_SYMBOLS = {
  GetDriveTypeW: { args: ["ptr"], returns: "u32" },
  GetVolumeNameForVolumeMountPointW: { args: ["ptr", "ptr", "u32"], returns: "i32" },
  CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "u64"], returns: "u64" },
  GetFileInformationByHandleEx: { args: ["u64", "i32", "ptr", "u32"], returns: "i32" },
  SetFileInformationByHandle: { args: ["u64", "i32", "ptr", "u32"], returns: "i32" },
  GetFileType: { args: ["u64"], returns: "u32" },
  GetFinalPathNameByHandleW: { args: ["u64", "ptr", "u32", "u32"], returns: "u32" },
  ReadFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
  SetFilePointerEx: { args: ["u64", "i64", "ptr", "u32"], returns: "i32" },
  FlushFileBuffers: { args: ["u64"], returns: "i32" },
  CloseHandle: { args: ["u64"], returns: "i32" },
} as const satisfies Symbols;
const NT_SYMBOLS = {
  NtCreateFile: { args: ["ptr", "u32", "ptr", "ptr", "ptr", "u32", "u32", "u32", "u32", "ptr", "u32"], returns: "i32" },
  NtQuerySecurityObject: { args: ["u64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
} as const satisfies Symbols;

const REPARSE = 0x400;
const DIRECTORY_ATTR = 0x10;
const INVALID_HANDLE = 0xffffffffffffffffn;
/** Directory pins deny delete (and therefore rename) but allow read/write opens. */
export const SHARE_DIR = 0x3; // FILE_SHARE_READ | FILE_SHARE_WRITE

export const ACCESS_READ = 0x100081;

const FILE_OPEN = 1;
// FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT, plus the object-kind bit.
const DIR_OPTIONS = 0x200020 | 0x1;
const FILE_OPTIONS = 0x200020 | 0x40;

export interface StoreIdentity { readonly volumeSerial: string; readonly fileId: string }
export interface StoreInspection extends StoreIdentity {
  readonly size: number;
  readonly links: number;
  readonly deletePending: boolean;
}

export interface Native {
  ffi: typeof import("bun:ffi");
  kernel: Library<typeof KERNEL_SYMBOLS>;
  nt: Library<typeof NT_SYMBOLS>;
}

let nativePromise: Promise<Native> | undefined;
export function loadNative(): Promise<Native> {
  if (process.platform !== "win32" || process.arch !== "x64") {
    return Promise.reject(new Error("unsupported_store"));
  }
  nativePromise ??= (async () => {
    const ffi = await import("bun:ffi");
    return { ffi, kernel: ffi.dlopen("kernel32.dll", KERNEL_SYMBOLS), nt: ffi.dlopen("ntdll.dll", NT_SYMBOLS) };
  })().catch(() => { nativePromise = undefined; throw new Error("unsupported_store"); });
  return nativePromise;
}

export const unsafe = (): Error => new Error("unsafe_store");
/** A link, a limit or a kind of path that is refused as it is. Every other unsafe_store may be gone at the next look. */
export class UnsafeLayoutError extends Error { constructor() { super("unsafe_store"); } }
const enoent = (): NodeJS.ErrnoException => Object.assign(new Error("ENOENT"), { code: "ENOENT" });

// General ledger callers retain their existing best-effort close contract.
export class PinSet {
  private readonly handles: bigint[] = [];
  keep(handle: bigint): bigint { this.handles.push(handle); return handle; }
  release(handle: bigint, kernel: Library<typeof KERNEL_SYMBOLS>): void {
    const index = this.handles.lastIndexOf(handle);
    if (index >= 0) this.handles.splice(index, 1);
    kernel.symbols.CloseHandle(handle);
  }
  closeAll(kernel: Library<typeof KERNEL_SYMBOLS>): void {
    for (const handle of this.handles.splice(0).reverse()) kernel.symbols.CloseHandle(handle);
  }
}

function components(path: string): { drive: string; names: string[] } | null {
  if (typeof path !== "string" || path.length > 8192 || !/^[A-Za-z]:[\\/]/.test(path)) return null;
  const names = path.slice(3).split(/[\\/]/);
  if (!names.length || names.length > 64 || names.some(name => !name || name === "." || name === ".."
    || /[\x00-\x1f<>:"|?*]/.test(name) || /[. ]$/.test(name)
    || /^(?:con|prn|aux|nul|com[1-9\xb9\xb2\xb3]|lpt[1-9\xb9\xb2\xb3])(?:\.|$)/i.test(name))) return null;
  return { drive: path.slice(0, 2).toUpperCase() + "\\", names };
}

export interface Ctx {
  readonly ffi: typeof import("bun:ffi");
  readonly kernel: Library<typeof KERNEL_SYMBOLS>;
  readonly nt: Library<typeof NT_SYMBOLS>;
  readonly pins: PinSet;
}

export const wide = (text: string): Buffer => Buffer.from(text + "\0", "utf16le");
// OBJECT_ATTRIBUTES contains unmanaged pointers to UNICODE_STRING and its text.
// Root every backing buffer through NtCreateFile, including across GC/JIT pressure.
const activeRelativeOpenBuffers = new Set<Buffer>();

export function keep(ctx: Ctx, handle: bigint): bigint {
  if (handle === 0n || handle === INVALID_HANDLE) throw unsafe();
  return ctx.pins.keep(handle);
}

export function info(ctx: Ctx, handle: bigint, infoClass: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  if (!ctx.kernel.symbols.GetFileInformationByHandleEx!(handle, infoClass, ctx.ffi.ptr(buffer), length)) {
    throw unsafe();
  }
  return buffer;
}

/** Full identity/type observation for one held handle; kind is asserted by the caller. */
export function inspect(ctx: Ctx, handle: bigint, directory: boolean): StoreInspection {
  if (ctx.kernel.symbols.GetFileType!(handle) !== 1) throw unsafe(); // FILE_TYPE_DISK
  const basic = info(ctx, handle, 0, 40); // FILE_BASIC_INFO: 4 LARGE_INTEGERs, attributes.
  const attributes = basic.readUInt32LE(32);
  if (attributes & REPARSE) throw new UnsafeLayoutError();
  if (Boolean(attributes & DIRECTORY_ATTR) !== directory) throw new UnsafeLayoutError();
  const id = info(ctx, handle, 18, 24); // FILE_ID_INFO: volume serial and 128-bit file ID.
  const standard = info(ctx, handle, 1, 24); // FILE_STANDARD_INFO.
  const size = standard.readBigInt64LE(8);
  if (size < 0n || size > BigInt(Number.MAX_SAFE_INTEGER)) throw unsafe();
  if (standard.readUInt8(20) !== 0) throw unsafe(); // DeletePending is one byte; offset 21 is Directory.
  return { volumeSerial: id.readBigUInt64LE(0).toString(16), fileId: id.subarray(8, 24).toString("hex"),
    size: Number(size), links: standard.readUInt32LE(16), deletePending: false };
}

export function sameIdentity(a: StoreIdentity, b: StoreIdentity): boolean {
  return a.volumeSerial === b.volumeSerial && a.fileId === b.fileId;
}

export function assertCanonicalPath(ctx: Ctx, handle: bigint, path: string): void {
  const output = Buffer.alloc(32768 * 2);
  const length = ctx.kernel.symbols.GetFinalPathNameByHandleW!(handle, ctx.ffi.ptr(output), 32768, 0);
  if (!length || length >= 32768) throw unsafe();
  if (!windowsCanonicalPathMatches(path, output.toString("utf16le", 0, length * 2))) throw new UnsafeLayoutError();
}

export function relOpen(
  ctx: Ctx,
  parent: bigint,
  component: string,
  directory: boolean,
  access: number,
  share: number,
): bigint {
  const name = wide(component);
  const unicode = Buffer.alloc(16);
  const attributes = Buffer.alloc(48);
  const output = Buffer.alloc(8);
  const status = Buffer.alloc(16);
  const borrowed = [name, unicode, attributes, output, status];
  for (const buffer of borrowed) activeRelativeOpenBuffers.add(buffer);
  try {
  unicode.writeUInt16LE(name.length - 2, 0);
  unicode.writeUInt16LE(name.length, 2);
  unicode.writeBigUInt64LE(BigInt(ctx.ffi.ptr(name)), 8);
  attributes.writeUInt32LE(48, 0);
  attributes.writeBigUInt64LE(parent, 8);
  attributes.writeBigUInt64LE(BigInt(ctx.ffi.ptr(unicode)), 16);
  attributes.writeUInt32LE(0x40, 24); // OBJ_CASE_INSENSITIVE; one component only.
  const result = ctx.nt.symbols.NtCreateFile!(ctx.ffi.ptr(output), access, ctx.ffi.ptr(attributes),
    ctx.ffi.ptr(status), null, 0, share, FILE_OPEN, directory ? DIR_OPTIONS : FILE_OPTIONS, null, 0);
  if (result < 0) {
    const status32 = result >>> 0;
    if (status32 === 0xc0000034 || status32 === 0xc000003a) throw enoent(); // object/path not found
    throw new Error("unsafe_store", { cause: { nativeStatus: status32 } });
  }
  const handle = keep(ctx, output.readBigUInt64LE(0));
  return handle;
  } finally { for (const buffer of borrowed) activeRelativeOpenBuffers.delete(buffer); }
}

/** Volume root via the strict GUID mount path; remote or absent volumes refuse. */
function openVolumeRoot(ctx: Ctx, drive: string): bigint {
  const mount = wide(drive);
  const name = Buffer.alloc(100 * 2);
  if (![2, 3, 5, 6].includes(Number(ctx.kernel.symbols.GetDriveTypeW!(ctx.ffi.ptr(mount))))) {
    throw new UnsafeLayoutError();
  }
  if (!ctx.kernel.symbols.GetVolumeNameForVolumeMountPointW!(ctx.ffi.ptr(mount), ctx.ffi.ptr(name), 100)) {
    throw unsafe();
  }
  const guid = name.toString("utf16le").split("\0", 1)[0]!;
  if (!/^\\\\\?\\Volume\{[0-9a-f-]{36}\}\\$/i.test(guid)) throw unsafe();
  const path = wide(guid);
  const handle = keep(ctx, BigInt(ctx.kernel.symbols.CreateFileW!(ctx.ffi.ptr(path), ACCESS_READ,
    SHARE_DIR, null, 3, 0x02200000, 0n)));
  inspect(ctx, handle, true);
  return handle;
}

export function readAll(ctx: Ctx, handle: bigint, limit: number): Buffer {
  // Held pins are re-read across phases — owner.json is re-read at release after
  // the acquire-time read left the position at EOF — so rewind first, or a second
  // readAll on the same handle sees an empty file and fails closed.
  if (!ctx.kernel.symbols.SetFilePointerEx!(handle, 0n, null, 0)) throw unsafe(); // FILE_BEGIN
  const bytes = Buffer.alloc(limit);
  const chunk = Buffer.alloc(Math.min(1024 * 1024, Math.max(1, limit)));
  const read = Buffer.alloc(4);
  let offset = 0;
  while (offset < limit) {
    const length = Math.min(chunk.length, limit - offset);
    if (!ctx.kernel.symbols.ReadFile!(handle, ctx.ffi.ptr(chunk), length, ctx.ffi.ptr(read), null)) {
      throw unsafe();
    }
    const count = read.readUInt32LE(0);
    if (!count || count > length) throw unsafe();
    chunk.copy(bytes, offset, 0, count);
    offset += count;
  }
  // Any byte past the bound means the file changed while held open.
  if (!ctx.kernel.symbols.ReadFile!(handle, ctx.ffi.ptr(chunk), 1, ctx.ffi.ptr(read), null)
    || read.readUInt32LE(0) !== 0) throw unsafe();
  return bytes;
}

interface ChainEntry {
  readonly path: string;
  readonly handle: bigint;
  readonly inspection: StoreInspection;
}

// Pin the GUID mount root, then open every descendant relative to its held parent.
// FILE_SHARE_READ | FILE_SHARE_WRITE prevents replacement of each directory.
export function pinChain(ctx: Ctx, absolutePath: string, leafAccess: number): ChainEntry[] {
  const parsed = components(absolutePath);
  if (!parsed) throw new UnsafeLayoutError();
  const chain: ChainEntry[] = [];
  let parent = openVolumeRoot(ctx, parsed.drive);
  let current = parsed.drive;
  for (let index = 0; index < parsed.names.length; index++) {
    const access = index === parsed.names.length - 1 ? leafAccess : ACCESS_READ;
    const handle = relOpen(ctx, parent, parsed.names[index]!, true, access, SHARE_DIR);
    const inspection = inspect(ctx, handle, true);
    current = join(current, parsed.names[index]!);
    assertCanonicalPath(ctx, handle, current);
    chain.push({ path: current, handle, inspection });
    parent = handle;
  }
  return chain;
}

// Windows may deny ReplaceIfExists while a reader holds the prior file despite
// share-delete. Order these handles locally while retaining the on-disk mutex.
const filesInUse = new Map<string, { readers: Set<Promise<void>>; writer?: Promise<void> }>();
export async function withWindowsJobFileAccess<T>(path: string, mode: "read" | "publish", run: () => T | Promise<T>): Promise<T> {
  const key = path.toLowerCase();
  const file = filesInUse.get(key) ?? { readers: new Set<Promise<void>>(), writer: undefined };
  const priorWriter = file.writer;
  const activeReads = mode === "publish" ? [...file.readers] : [];
  const done = Promise.withResolvers<void>();
  if (mode === "publish") file.writer = done.promise;
  else file.readers.add(done.promise);
  filesInUse.set(key, file);
  try {
    if (priorWriter) await priorWriter;
    if (activeReads.length) await Promise.all(activeReads);
    return await run();
  } finally {
    file.readers.delete(done.promise);
    if (file.writer === done.promise) delete file.writer;
    if (!file.writer && !file.readers.size) filesInUse.delete(key);
    done.resolve();
  }
}

/** Read the owner, group and DACL from the same pinned file as its only data stream. */
export function pinnedFileSecurity(ctx: Ctx, file: bigint, size: number): Buffer {
  const stream = info(ctx, file, 7, 4096); // FileStreamInfo. Require only the unnamed data stream.
  if (stream.readUInt32LE(0) !== 0 || stream.readUInt32LE(4) !== 14
    || stream.toString("utf16le", 24, 38) !== "::$DATA" || stream.readBigInt64LE(8) !== BigInt(size)) throw unsafe();
  const descriptor = Buffer.alloc(65536), count = Buffer.alloc(4);
  if (ctx.nt.symbols.NtQuerySecurityObject!(file, 7, ctx.ffi.ptr(descriptor), descriptor.length, ctx.ffi.ptr(count)) !== 0
    || !count.readUInt32LE() || count.readUInt32LE() > descriptor.length) throw unsafe();
  return descriptor.subarray(0, count.readUInt32LE());
}

export function openRecoveryContext(config: string): Ctx {
  if (process.platform !== "win32" || process.arch !== "x64") throw unsafe();
  assertNotRealHomeUnderTest(config);
  const kernel = recoveryFfi.dlopen("kernel32.dll", KERNEL_SYMBOLS);
  try { return { ffi: recoveryFfi, kernel, nt: recoveryFfi.dlopen("ntdll.dll", NT_SYMBOLS), pins: new PinSet() }; }
  catch (error) { kernel.close(); throw error; }
}
