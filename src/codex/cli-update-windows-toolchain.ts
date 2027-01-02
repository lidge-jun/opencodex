import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { basename, join, resolve, toNamespacedPath } from "node:path";
import {
  refusedWindowsEntry,
  verifyWindowsEntriesAclAsync,
  windowsOwnerAclTimedOut,
  type WindowsAclEntry,
} from "../lib/windows-owner-acl";
import { WindowsApplyAcquisition, WindowsApplyAuthorityPins, windowsCliApplyPrefixSupported } from "./cli-update-job-store-windows";
import { checkWindowsInstallNamespace, type WindowsInstallNamespaceCheck } from "./cli-update-windows-observation";
import {
  measureWindowsUpdateStep,
  measureWindowsUpdateStepAsync,
  recordWindowsUpdateCount,
} from "./cli-update-windows-timing";
import {
  ACCESS_READ,
  ACL_VERIFY_TIMEOUT_MS,
  SHARE_DIR,
  SHARE_LEAF,
  UnsafeLayoutError,
  type Ctx,
  inspect,
  loadNative,
  pinChain,
  relOpen,
  unsafe,
} from "./windows-cli-store-pins";

export class WindowsCliToolchainCleanupError extends Error {
  constructor(readonly acquisition: WindowsApplyAcquisition) { super("toolchain_cleanup_unverified"); }
}

export class WindowsToolchainRefusedError extends Error {
  constructor(readonly path: string) { super("unsafe_store"); }
}

// Failed native closes remain strongly owned even when acquisition rejects.
const retainedToolchains = new Set<WindowsApplyAcquisition>();

const STREAM_CHUNK_BYTES = 1024 * 1024;

function aclTargets(entries: readonly WindowsAclEntry[]): WindowsAclEntry[] {
  return entries.map(entry => ({ ...entry, path: toNamespacedPath(entry.path) }));
}

function deduplicateAclEntries(entries: readonly WindowsAclEntry[]): WindowsAclEntry[] {
  const seen = new Set<string>();
  const unique: WindowsAclEntry[] = [];
  for (const entry of entries) {
    const key = `${entry.path.toLowerCase()}\0${entry.directory ? "d" : "f"}\0${entry.policy ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(entry);
  }
  return unique;
}

function hashPinnedFile(ctx: Ctx, handle: bigint, limit: number, chunk: Buffer, read: Buffer): string {
  if (!ctx.kernel.symbols.SetFilePointerEx!(handle, 0n, null, 0)) throw unsafe();
  const hash = createHash("sha256");
  let offset = 0;
  while (offset < limit) {
    const length = Math.min(chunk.length, limit - offset);
    if (!ctx.kernel.symbols.ReadFile!(handle, ctx.ffi.ptr(chunk), length, ctx.ffi.ptr(read), null)) {
      throw unsafe();
    }
    const count = read.readUInt32LE(0);
    if (!count || count > length) throw unsafe();
    hash.update(chunk.subarray(0, count));
    offset += count;
  }
  if (!ctx.kernel.symbols.ReadFile!(handle, ctx.ffi.ptr(chunk), 1, ctx.ffi.ptr(read), null)
    || read.readUInt32LE(0) !== 0) throw unsafe();
  return hash.digest("hex");
}

export async function evaluateWindowsApplyRefusal(
  prefix: string,
  deps: {
    readonly checkNamespace?: (prefix: string) => WindowsInstallNamespaceCheck;
    readonly prefixSupported?: (prefix: string) => Promise<boolean>;
    readonly timedOut?: () => boolean;
  } = {},
): Promise<"installation_readback_limit" | "windows_apply_disabled" | "permission_check_timeout" | null> {
  const namespace = measureWindowsUpdateStep("prefix_namespace", () => (deps.checkNamespace ?? checkWindowsInstallNamespace)(prefix));
  if (namespace === "installation_readback_limit") return "installation_readback_limit";
  if (namespace !== "supported") return "windows_apply_disabled";
  if (await measureWindowsUpdateStepAsync("prefix_acl", () => (deps.prefixSupported ?? windowsCliApplyPrefixSupported)(prefix))) return null;
  return (deps.timedOut ?? windowsOwnerAclTimedOut)() ? "permission_check_timeout" : "windows_apply_disabled";
}

export async function openWindowsCliToolchainAuthority(node: string, npmRoot: string, content: boolean) {
  const { ffi, kernel, nt } = await loadNative();
  const pins = new WindowsApplyAuthorityPins(), ctx: Ctx = { ffi, kernel, nt, pins };
  const acquisition = new WindowsApplyAcquisition(ctx, pins);
  retainedToolchains.add(acquisition);
  let transferred = false, closed = false, total = 0, looking = resolve(node, "..");
  const entries: WindowsAclEntry[] = [], observations: unknown[] = [];
  const canonicalBuf = Buffer.alloc(32768 * 2);
  const hashChunkBuf = content ? Buffer.alloc(STREAM_CHUNK_BYTES) : undefined;
  const hashReadBuf = content ? Buffer.alloc(4) : undefined;
  const canonical = (handle: bigint): string => {
    const length = kernel.symbols.GetFinalPathNameByHandleW(handle, ffi.ptr(canonicalBuf), 32768, 0);
    if (!length || length >= 32768) throw unsafe();
    const path = canonicalBuf.toString("utf16le", 0, length * 2);
    if (!/^\\\\\?\\[a-z]:\\/i.test(path)) throw new UnsafeLayoutError();
    return path.slice(4);
  };
  const add = (handle: bigint, directory: boolean, policy: WindowsAclEntry["policy"], knownPath?: string) => {
    const identity = inspect(ctx, handle, directory), path = knownPath ?? canonical(handle);
    entries.push({ path, directory, policy });
    if (entries.length > 8192) throw new UnsafeLayoutError();
    if (!directory) {
      total += identity.size;
      if (identity.links !== 1 || identity.size > 128 * 1024 * 1024 || total > 512 * 1024 * 1024) throw new UnsafeLayoutError();
      const digest = content ? hashPinnedFile(ctx, handle, identity.size, hashChunkBuf!, hashReadBuf!) : "";
      observations.push([path.toLowerCase(), identity, digest]);
    } else observations.push([path.toLowerCase(), identity.volumeSerial, identity.fileId]);
    return path;
  };
  try {
    measureWindowsUpdateStep("toolchain_walk_hash", () => {
      const nodeParent = pinChain(ctx, resolve(node, ".."), ACCESS_READ);
      let parentPath = "";
      for (const entry of nodeParent) parentPath = add(entry.handle, true, "trusted-ancestry");
      const parent = nodeParent.at(-1); if (!parent) throw unsafe();
      entries[entries.length - 1] = { path: parentPath, directory: true, policy: "write-private" };
      add(relOpen(ctx, parent.handle, basename(node), false, ACCESS_READ, SHARE_LEAF), false, "write-private");
      for (const entry of readdirSync(parentPath)) if (/\.dll$/i.test(entry)) {
        add(relOpen(ctx, parent.handle, entry, false, ACCESS_READ, SHARE_LEAF), false, "write-private");
      }
      looking = npmRoot;
      const npmChain = pinChain(ctx, npmRoot, ACCESS_READ);
      const npmChainPaths: string[] = [];
      for (const entry of npmChain) {
        const entryPath = canonical(entry.handle);
        npmChainPaths.push(entryPath);
        add(entry.handle, true, entryPath.length >= parentPath.length ? "write-private" : "trusted-ancestry", entryPath);
      }
      const walk = (handle: bigint, dirPath: string) => {
        for (const entry of readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          const directory = entry.isDirectory();
          looking = join(dirPath, entry.name);
          const child = relOpen(ctx, handle, entry.name, directory, ACCESS_READ, SHARE_LEAF);
          const childPath = add(child, directory, "write-private");
          if (directory) walk(child, childPath);
        }
      };
      walk(npmChain.at(-1)!.handle, npmChainPaths.at(-1)!);
      for (let idx = 0; idx < npmChain.length - 1; idx++) {
        looking = join(npmChainPaths[idx]!, "node_modules");
        try { add(relOpen(ctx, npmChain[idx]!.handle, "node_modules", true, ACCESS_READ, SHARE_DIR), true, "write-private"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      }
    });
    recordWindowsUpdateCount("toolchain_entries", entries.length);
    const uniqueEntries = deduplicateAclEntries(entries);
    await measureWindowsUpdateStepAsync("toolchain_acl", async () => {
      for (let i = 0; i < uniqueEntries.length; i += 512) {
        const batch = uniqueEntries.slice(i, i + 512);
        if (await verifyWindowsEntriesAclAsync(aclTargets(batch), ACL_VERIFY_TIMEOUT_MS)) continue;
        const refused = windowsOwnerAclTimedOut() ? undefined : refusedWindowsEntry(aclTargets(batch), ACL_VERIFY_TIMEOUT_MS);
        if (typeof refused === "number") throw new WindowsToolchainRefusedError(batch[refused]!.path);
        throw unsafe();
      }
    });
    const digest = createHash("sha256").update(JSON.stringify(observations)).digest("hex");
    transferred = true;
    return { digest, async release(): Promise<boolean> {
      if (closed) return false; closed = true;
      pins.closeAll(kernel);
      if (pins.remaining) throw new WindowsCliToolchainCleanupError(acquisition);
      retainedToolchains.delete(acquisition); return true;
    } };
  } catch (error) {
    throw error instanceof UnsafeLayoutError ? new WindowsToolchainRefusedError(looking) : error;
  } finally { if (!transferred) {
    pins.closeAll(kernel);
    if (pins.remaining) throw new WindowsCliToolchainCleanupError(acquisition);
    retainedToolchains.delete(acquisition);
  } }
}
