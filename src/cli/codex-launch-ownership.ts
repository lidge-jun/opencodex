import { dlopen, ptr, read, type Pointer } from "bun:ffi";
import { closeSync, fstatSync, lstatSync, openSync, readlinkSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep, win32 } from "node:path";
import { resolveWindowsCurrentSid } from "../codex/windows-current-sid";
import { resolveTrustedWindowsPowerShellExe, resolveTrustedWindowsSystemDirectory } from "../lib/windows-elevation";
import type { WindowsPermissionRead } from "../lib/windows-file-permissions";
import { windowsHeldPermissionReader } from "../lib/windows-held-permissions";
import type { CodexTokenRefusal, CodexTokenRefusalReporter } from "./codex-launch-diagnostics";

type OwnershipStat = Pick<Stats, "uid" | "mode" | "isFile" | "isDirectory" | "isSymbolicLink"> & {
  dev: number | bigint; ino: number | bigint;
};

function ownershipStat(path: string): OwnershipStat {
  if (process.platform !== "darwin") return lstatSync(path);
  // Keep 64-bit object identities exact; ownership and permission fields fit u32.
  const stat = lstatSync(path, { bigint: true });
  return { dev: stat.dev, ino: stat.ino, uid: Number(stat.uid), mode: Number(stat.mode),
    isFile: () => stat.isFile(), isDirectory: () => stat.isDirectory(), isSymbolicLink: () => stat.isSymbolicLink() };
}

// Paths are environment data, never interpolated PowerShell source. The token is
// not read until this read-only subprocess and the config checks have succeeded.
const SCRIPT = String.raw`
$ErrorActionPreference='Stop'
try {
  $user=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $trusted=@($user,'S-1-5-18','S-1-5-32-544')
  $installer='S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
  $sections=[System.Security.AccessControl.AccessControlSections]'Owner,Access'
  $paths=@($env:OCX_CODEX_OWNED_HOME,[System.IO.Path]::Combine($env:OCX_CODEX_OWNED_HOME,'config.toml'))
  $exactOwners=2
  $chain=$env:OCX_CODEX_PATH_CHAIN -eq '1'
  if ($chain) {
    $paths=ConvertFrom-Json -InputObject $env:OCX_CODEX_OWNED_PATHS
    if ($paths.Count -eq 0) { exit 1 }
    $exactOwners=0
  }
  if ($env:OCX_CODEX_NAMESPACE_CHECK -eq '1') {
    $systemDir=$env:OCX_CODEX_NAMESPACE_FIXTURE
    if ([string]::IsNullOrEmpty($systemDir)) {
      $programData=[Environment]::GetFolderPath([Environment+SpecialFolder]::CommonApplicationData)
      if ([string]::IsNullOrEmpty($programData)) { exit 1 }
      $systemDir=[System.IO.Path]::Combine($programData,'OpenAI','Codex')
    }
    foreach ($file in @('config.toml','requirements.toml','managed_config.toml')) {
      try { $null=[System.IO.File]::GetAttributes([System.IO.Path]::Combine($systemDir,$file)); exit 3 }
      catch [System.IO.FileNotFoundException] { }
      catch [System.IO.DirectoryNotFoundException] { }
    }
    $existing=$systemDir
    while ($true) {
      try { $attributes=[System.IO.File]::GetAttributes($existing); break }
      catch [System.IO.FileNotFoundException] { }
      catch [System.IO.DirectoryNotFoundException] { }
      $existing=[System.IO.Path]::GetDirectoryName($existing)
      if ([string]::IsNullOrEmpty($existing)) { exit 1 }
    }
    if (($attributes -band [System.IO.FileAttributes]::Directory) -eq 0) { exit 1 }
    $paths=@($existing)
    $exactOwners=0
  }
  $parent=[System.IO.Directory]::GetParent($paths[0])
  while ($null -ne $parent) { $paths+= $parent.FullName; $parent=$parent.Parent }
  for ($i=0;$i -lt $paths.Count;$i++) {
    $path=$paths[$i]
    $reparse=([System.IO.File]::GetAttributes($path) -band [System.IO.FileAttributes]::ReparsePoint) -ne 0
    if (!$chain -and $reparse) { exit 1 }
    if ([System.IO.Directory]::Exists($path)) { $acl=[System.Security.AccessControl.DirectorySecurity]::new($path,$sections) }
    else { $acl=[System.Security.AccessControl.FileSecurity]::new($path,$sections) }
    $raw=[System.Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(),0)
    if ($i -lt $exactOwners -and $raw.Owner.Value -ne $user) { exit 1 }
    if ($i -ge $exactOwners -and $trusted -notcontains $raw.Owner.Value -and $raw.Owner.Value -ne $installer) { exit 1 }
    if ($null -eq $raw.DiscretionaryAcl -or ([int]$raw.ControlFlags -band 4) -eq 0) { exit 1 }
    foreach ($ace in $raw.DiscretionaryAcl) {
      if ($ace -isnot [System.Security.AccessControl.CommonAce] -or $ace.IsCallback) { exit 1 }
      if (([int]$ace.AceFlags -band 8) -ne 0) { continue }
      if ([int]$ace.AceType -eq 1) { continue }
      if ([int]$ace.AceType -ne 0) { exit 1 }
      $sid=$ace.SecurityIdentifier.Value
      if ($trusted -contains $sid) { continue }
      # TrustedInstaller is an OS authority on ancestors only, never on the two owned entries.
      if ($i -ge $exactOwners -and $sid -eq $installer) { continue }
      # Include generic writes/all, DELETE, WRITE_DAC, WRITE_OWNER, and directory DELETE_CHILD.
      $mask=[int64]$ace.AccessMask -band 4294967295
      $mutation=1343029590
      if (($chain -and $i -gt 0 -and !$reparse) -or
        (!$chain -and ($i -ge 2 -or ($exactOwners -eq 0 -and $i -ge 1)))) { $mutation=1343029312 }
      if (($mask -band $mutation) -ne 0) {
        if ($exactOwners -eq 0) { exit 2 }
        exit 1
      }
    }
  }
  exit 0
} catch { exit 1 }
`;
const ENCODED_SCRIPT = Buffer.from(SCRIPT, "utf16le").toString("base64");
const WINDOWS_SID_RE = /^S-1-\d+(?:-\d+)+$/i;
const WINDOWS_SYSTEM_SID = "S-1-5-18";
const WINDOWS_ADMIN_SID = "S-1-5-32-544";
const WINDOWS_TRUSTED_INSTALLER_SID = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
// Match SCRIPT's exact mutation bitmasks (unsigned 32-bit):
// 1343029590 = GENERIC_WRITE | GENERIC_ALL | WRITE_OWNER | WRITE_DAC | DELETE | FILE_WRITE_ATTRIBUTES | FILE_DELETE_CHILD | FILE_WRITE_EA | FILE_APPEND_DATA | FILE_WRITE_DATA
// 1343029312 = GENERIC_WRITE | GENERIC_ALL | WRITE_OWNER | WRITE_DAC | DELETE | FILE_DELETE_CHILD
const WINDOWS_MUTATION_STRICT = 1343029590;
const WINDOWS_MUTATION_ANCESTOR = 1343029312;
const WINDOWS_INHERIT_ONLY_ACE = 8;
// FOLDERID_ProgramData ({62AB5D82-FDC1-4DC3-A9DD-070D1D495D97}), little-endian Data1/Data2/Data3.
const PROGRAM_DATA_FOLDER_ID = Buffer.from("825dab62c1fdc34da9dd070d1d495d97", "hex");

export interface WindowsLaunchNativeAclSource {
  userSid(): string;
  read(path: string, directory: boolean): WindowsPermissionRead;
  programData?(): string | null;
  lstat?(path: string): { isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean };
}

export type WindowsNativeOwnershipVerdict =
  | { readonly kind: "allow" }
  | { readonly kind: "refuse"; readonly refusal: CodexTokenRefusal }
  | { readonly kind: "inconclusive" };

let programDataLookup: (() => string | null) | null | undefined;
function resolveWindowsProgramDataNative(): string | null {
  if (programDataLookup === undefined) {
    if (process.platform !== "win32" || process.arch !== "x64") {
      programDataLookup = null;
    } else {
      try {
        const systemDir = resolveTrustedWindowsSystemDirectory();
        const shell = dlopen(win32.join(systemDir, "shell32.dll"), {
          SHGetKnownFolderPath: { args: ["ptr", "u32", "ptr", "ptr"], returns: "i32" },
        });
        let ole;
        try {
          ole = dlopen(win32.join(systemDir, "ole32.dll"), {
            CoTaskMemFree: { args: ["ptr"], returns: "void" },
          });
        } catch (error) {
          shell.close();
          throw error;
        }
        programDataLookup = () => {
          const output = new BigUint64Array(1);
          let address = 0;
          try {
            const hr = shell.symbols.SHGetKnownFolderPath(ptr(PROGRAM_DATA_FOLDER_ID), 0, null, ptr(output));
            address = Number(output[0]);
            if (hr !== 0 || !Number.isSafeInteger(address) || address <= 0) return null;
            const units: number[] = [];
            for (let index = 0; index < 32_768; index += 1) {
              const unit = read.u16(address as Pointer, index * 2);
              if (unit === 0) {
                const value = String.fromCharCode(...units);
                return win32.isAbsolute(value) && /^[A-Za-z]:\\/.test(value) ? value : null;
              }
              units.push(unit);
            }
            return null;
          } catch {
            return null;
          } finally {
            if (address > 0 && Number.isSafeInteger(address)) ole.symbols.CoTaskMemFree(address as Pointer);
          }
        };
      } catch {
        programDataLookup = null;
      }
    }
  }
  return programDataLookup ? programDataLookup() : null;
}

function windowsNativeLaunchAclSource(): WindowsLaunchNativeAclSource | null {
  const reader = windowsHeldPermissionReader();
  if (!reader) return null;
  return {
    userSid: () => resolveWindowsCurrentSid(() => { throw new Error("native account lookup unavailable"); }),
    read: (path, directory) => reader.read(path, directory),
    programData: resolveWindowsProgramDataNative,
  };
}

let windowsLaunchNativeAclSetupForTests: (() => WindowsLaunchNativeAclSource | null) | null = null;
/** Test hook to supply a deterministic native ACL reader or force PowerShell fallback with `() => null`. */
export function setWindowsLaunchNativeAclSourceForTests(
  source: WindowsLaunchNativeAclSource | (() => WindowsLaunchNativeAclSource | null) | null,
): void {
  windowsLaunchNativeAclSetupForTests = source === null || typeof source === "function" ? source : () => source;
}

/**
 * In-process Windows ACL fast path matching SCRIPT's exact owner and DACL policy.
 * Returns "inconclusive" for reparse points, short/non-local paths, unreadable descriptors
 * or unsupported ACE types so the caller falls back to the bounded PowerShell check.
 */
export function evaluateWindowsOwnershipNative(
  source: WindowsLaunchNativeAclSource,
  home: string,
  namespace: boolean,
  fixtureDirectory?: string,
  paths?: readonly string[],
): WindowsNativeOwnershipVerdict {
  try {
    const rawUser = source.userSid();
    if (!WINDOWS_SID_RE.test(rawUser)) return { kind: "inconclusive" };
    const user = rawUser.toUpperCase();
    const trusted = new Set([user, WINDOWS_SYSTEM_SID, WINDOWS_ADMIN_SID]);
    const statPath = source.lstat ?? ((target: string) => lstatSync(target));
    const chain = paths !== undefined;
    let exactOwners = 2;
    const entries: { path: string; directory: boolean }[] = [];

    if (chain) {
      if (paths.length === 0) return { kind: "refuse", refusal: "ownership" };
      exactOwners = 0;
      for (const entry of paths) {
        let st;
        try { st = statPath(entry); }
        catch { return { kind: "inconclusive" }; }
        if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) return { kind: "inconclusive" };
        entries.push({ path: win32.resolve(entry), directory: st.isDirectory() });
      }
    } else if (namespace) {
      exactOwners = 0;
      let systemDir = fixtureDirectory;
      if (!systemDir) {
        const programData = source.programData?.();
        if (!programData) return { kind: "inconclusive" };
        systemDir = win32.join(programData, "OpenAI", "Codex");
      }
      systemDir = win32.resolve(systemDir);
      for (const file of ["config.toml", "requirements.toml", "managed_config.toml"]) {
        try {
          statPath(win32.join(systemDir, file));
          return { kind: "refuse", refusal: "systemConfig" };
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code;
          if (code !== "ENOENT" && code !== "ENOTDIR") return { kind: "inconclusive" };
        }
      }
      let existing = systemDir;
      let existingStat: { isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean } | undefined;
      for (;;) {
        try {
          existingStat = statPath(existing);
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code;
          if (code !== "ENOENT" && code !== "ENOTDIR") return { kind: "inconclusive" };
        }
        const parent = win32.dirname(existing);
        if (!parent || parent === existing) return { kind: "inconclusive" };
        existing = parent;
      }
      if (!existingStat.isDirectory() || existingStat.isSymbolicLink()) return { kind: "inconclusive" };
      entries.push({ path: existing, directory: true });
    } else {
      if (!home) return { kind: "inconclusive" };
      const resolvedHome = win32.resolve(home);
      entries.push(
        { path: resolvedHome, directory: true },
        { path: win32.join(resolvedHome, "config.toml"), directory: false },
      );
    }

    const seenAfterFirst = new Set(entries.slice(1).map(item => item.path.toLowerCase()));
    for (let current = entries[0]!.path; ;) {
      const parent = win32.dirname(current);
      if (!parent || parent === current) break;
      const lower = parent.toLowerCase();
      if (!seenAfterFirst.has(lower)) {
        seenAfterFirst.add(lower);
        entries.push({ path: parent, directory: true });
      }
      current = parent;
    }

    for (let i = 0; i < entries.length; i++) {
      const target = entries[i]!;
      const readResult = source.read(target.path, target.directory);
      if (typeof readResult === "string" || readResult.ownerSid === null) return { kind: "inconclusive" };
      const owner = readResult.ownerSid.toUpperCase();
      if (i < exactOwners && owner !== user) {
        return { kind: "refuse", refusal: namespace ? "systemNamespace" : "ownership" };
      }
      if (i >= exactOwners && !trusted.has(owner) && owner !== WINDOWS_TRUSTED_INSTALLER_SID) {
        return { kind: "refuse", refusal: namespace ? "systemNamespace" : "ownership" };
      }
      if (readResult.list !== "present") {
        return { kind: "refuse", refusal: namespace ? "systemNamespace" : "ownership" };
      }
      const mutation = (chain && i > 0) || (!chain && (i >= 2 || (exactOwners === 0 && i >= 1)))
        ? WINDOWS_MUTATION_ANCESTOR
        : WINDOWS_MUTATION_STRICT;
      for (const ace of readResult.entries) {
        if ((ace.flags & WINDOWS_INHERIT_ONLY_ACE) !== 0) continue;
        if (ace.type === 1) continue;
        if (ace.type !== 0) return { kind: "inconclusive" };
        const sid = ace.sid.toUpperCase();
        if (trusted.has(sid)) continue;
        if (i >= exactOwners && sid === WINDOWS_TRUSTED_INSTALLER_SID) continue;
        if (((ace.mask >>> 0) & mutation) !== 0) {
          return { kind: "refuse", refusal: namespace ? "systemNamespaceWritable" : "ownership" };
        }
      }
    }
    return { kind: "allow" };
  } catch {
    return { kind: "inconclusive" };
  }
}

/** Why a permission check withholds the token, or null when it proved the paths are protected. */
export function windowsOwnershipRefusal(
  result: { success: boolean; exitedDueToTimeout?: boolean; exitCode: number | null }, namespace: boolean,
): CodexTokenRefusal | null {
  if (result.exitedDueToTimeout) return "checkTimeout";
  if (result.success) return null;
  if (!namespace) return "ownership";
  return result.exitCode === 2 ? "systemNamespaceWritable" : result.exitCode === 3 ? "systemConfig" : "systemNamespace";
}

export function windowsOwnershipCheck(home: string, namespace: boolean, fixtureDirectory?: string, report?: CodexTokenRefusalReporter, paths?: readonly string[]): boolean {
  const nativeSource = (windowsLaunchNativeAclSetupForTests ?? windowsNativeLaunchAclSource)();
  if (nativeSource) {
    const verdict = evaluateWindowsOwnershipNative(nativeSource, home, namespace, fixtureDirectory, paths);
    if (verdict.kind === "allow") return true;
    if (verdict.kind === "refuse") {
      report?.(verdict.refusal);
      return false;
    }
  }
  // Remove case aliases before constructing a Windows environment block. These
  // private protocol inputs must come from this call, never the caller's shell.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:OCX_CODEX_OWNED_HOME|OCX_CODEX_NAMESPACE_CHECK|OCX_CODEX_NAMESPACE_FIXTURE|OCX_CODEX_PATH_CHAIN|OCX_CODEX_OWNED_PATHS)$/i.test(key)));
  const result = Bun.spawnSync([
    resolveTrustedWindowsPowerShellExe(), "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", ENCODED_SCRIPT,
  ], { env: { ...inherited, OCX_CODEX_OWNED_HOME: home, OCX_CODEX_NAMESPACE_CHECK: namespace ? "1" : "0",
    OCX_CODEX_NAMESPACE_FIXTURE: fixtureDirectory, OCX_CODEX_PATH_CHAIN: paths ? "1" : "0",
    OCX_CODEX_OWNED_PATHS: JSON.stringify(paths) }, stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 5_000, windowsHide: true });
  const refusal = windowsOwnershipRefusal(result, namespace);
  if (refusal) report?.(refusal);
  return refusal === null;
}

/**
 * Inspect lexical entries as well as every link target; realpath alone loses replacement authority.
 * On Windows `report` receives the reason when the permission check itself refuses.
 */
export function codexLaunchProjectAliasIsOwned(path: string, report?: CodexTokenRefusalReporter): boolean {
  try {
    const paths = new Map<string, OwnershipStat>(), uid = process.getuid?.();
    const inspect = (entry: string): boolean => {
      if (paths.has(entry)) return true;
      const stat = ownershipStat(entry), parent = dirname(entry);
      paths.set(entry, stat);
      if (!stat.isSymbolicLink() && !stat.isDirectory() && !stat.isFile()) return false;
      if (process.platform !== "win32") {
        if (uid === undefined || (stat.uid !== uid && stat.uid !== 0)) return false;
        // Symlink modes are not access controls; their owner and parent protect the entry.
        if (!stat.isSymbolicLink() && (stat.mode & 0o022) !== 0
          && (!stat.isDirectory() || (stat.mode & 0o1000) === 0)) return false;
        const container = lstatSync(parent);
        if ((container.mode & 0o022) !== 0 && (container.mode & 0o1000) !== 0 && stat.uid !== uid) return false;
      }
      if (stat.isSymbolicLink()) {
        const target = readlinkSync(entry);
        // Keep dot segments: collapsing link/../target could hide the link that redirects it.
        if (!inspect(isAbsolute(target) ? target : parent + sep + target)) return false;
      }
      return parent === entry || inspect(parent);
    };
    if (!inspect(resolve(path))) return false;
    if (process.platform === "win32") return windowsOwnershipCheck("", false, undefined, report, [...paths.keys()]);
    return process.platform !== "darwin" || macHasNoManagedCodexPreferences(paths);
  } catch { return false; }
}

/** A missing system layer is safe only if another user cannot create it later. */
export function codexPosixSystemNamespace(platform: NodeJS.Platform = process.platform): string {
  // Darwin's /etc is a standard root-owned symlink; inspect its physical namespace.
  return platform === "darwin" ? "/private/etc/codex" : "/etc/codex";
}

export function codexLaunchSystemNamespaceIsSafe(fixtureDirectory?: string, report?: CodexTokenRefusalReporter): boolean {
  const refuse = (reason: CodexTokenRefusal): false => { report?.(reason); return false; };
  try {
    if (process.platform === "win32") return windowsOwnershipCheck("", true, fixtureDirectory, report);
    let path = fixtureDirectory ?? codexPosixSystemNamespace();
    for (const file of ["config.toml", "requirements.toml", "managed_config.toml"]) {
      try { lstatSync(join(path, file)); return refuse("systemConfig"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return refuse("systemNamespace"); }
    }
    for (;;) {
      try { lstatSync(path); break; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return refuse("systemNamespace"); }
      if (dirname(path) === path) return refuse("systemNamespace");
      path = dirname(path);
    }
    const paths = new Map<string, OwnershipStat>();
    for (;;) {
      const stat = ownershipStat(path);
      if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.uid !== process.getuid?.() && stat.uid !== 0)
        || ((stat.mode & 0o022) !== 0 && (paths.size === 0 || (stat.mode & 0o1000) === 0))) return refuse("systemNamespace");
      paths.set(path, stat);
      if (dirname(path) === path) break;
      path = dirname(path);
    }
    return process.platform !== "darwin" || macHasNoManagedCodexPreferences(paths) || refuse("systemNamespace");
  } catch { return refuse("systemNamespace"); }
}

/** Only for a descriptor-bound ACL query: absent FILESEC_ACL reports ENOENT. */
export function darwinAclDescriptorIsAbsent(descriptor: number | bigint | null, errorNumber: number): boolean {
  return !descriptor && errorNumber === 2;
}

/** Darwin's successful end-of-enumeration differs from POSIX. */
export function darwinAclInspectionIsEmpty(validResult: number, entryResult: number, errorNumber: number): boolean {
  // Darwin differs from POSIX: found entry => 0; a valid empty ACL => -1/EINVAL.
  return validResult === 0 && entryResult === -1 && errorNumber === 22;
}

// Tags, permission bits and enumeration constants: Apple's sys/acl.h
// https://github.com/apple-oss-distributions/Libc/blob/main/include/sys/acl.h
// WRITE_DATA/APPEND_DATA are also ADD_FILE/ADD_SUBDIRECTORY, respectively.
const DARWIN_ACL_MUTATION_PERMISSIONS = [2, 4, 5, 6, 8, 10, 12, 13].map(bit => 1 << bit);
const DARWIN_ACL_MUTATION_MASK = DARWIN_ACL_MUTATION_PERMISSIONS.reduce((mask, permission) => mask | permission, 0);

/** null means incomplete/unreadable enumeration; DENYs never conceal later ALLOWs. */
export function darwinAclEntriesAreSafe(entries: readonly { tag: number; perms: number }[] | null): boolean {
  return entries !== null && entries.every(({ tag, perms }) =>
    tag === 2 || (tag === 1 && (perms & DARWIN_ACL_MUTATION_MASK) === 0));
}

/** Match Codex's CFPreferencesAppValueIsForced test without reading preference contents. */
function macHasNoManagedCodexPreferences(paths: ReadonlyMap<string, OwnershipStat>): boolean {
  let library: { close(): void } | undefined;
  let aclLibrary: { close(): void } | undefined;
  try {
    const { dlopen, FFIType, ptr, read } = require("bun:ffi") as typeof import("bun:ffi");
    const acl = dlopen("/usr/lib/libSystem.B.dylib", {
      acl_get_fd_np: { args: [FFIType.i32, FFIType.i32], returns: FFIType.ptr },
      acl_get_entry: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
      acl_get_tag_type: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      acl_get_permset: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      acl_get_perm_np: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
      acl_valid: { args: [FFIType.ptr], returns: FFIType.i32 },
      acl_free: { args: [FFIType.ptr], returns: FFIType.i32 },
      __error: { args: [], returns: FFIType.ptr },
    });
    aclLibrary = acl;
    for (const [path, expected] of paths) {
      // Apple bsd/sys/fcntl.h: O_RDONLY=0, O_NONBLOCK=4, O_NOFOLLOW=0x100,
      // O_DIRECTORY=0x100000, O_SYMLINK=0x200000, O_CLOEXEC=0x1000000.
      // https://github.com/apple-oss-distributions/xnu/blob/main/bsd/sys/fcntl.h
      // O_NOFOLLOW rejects final links even with O_SYMLINK; select one by type.
      // O_SYMLINK opens a link itself; fstat below rejects non-link replacements.
      // Nonblocking open prevents a replaced regular file/FIFO from stalling admission.
      const fd = openSync(path, 0x1000004 | (expected.isSymbolicLink() ? 0x200000 : 0x100 | (expected.isDirectory() ? 0x100000 : 0)));
      try {
        const actual = fstatSync(fd, { bigint: true });
        if (actual.dev !== expected.dev || actual.ino !== expected.ino
          || Number(actual.mode & 0o170000n) !== (expected.mode & 0o170000)) return false;
        const entry = Buffer.alloc(8), tag = Buffer.alloc(4), permset = Buffer.alloc(8);
        const descriptor = acl.symbols.acl_get_fd_np(fd, 0x100); // ACL_TYPE_EXTENDED
        if (!descriptor) {
          // Read errno immediately. acl_get_fd_np uses fstatx_np on this open fd,
          // with no pathname lookup that could fail ENOENT after a rename/unlink.
          // Only filesec_get_property(FILESEC_ACL) can report absence as ENOENT.
          // https://github.com/apple-oss-distributions/Libc/blob/main/posix1e/acl_file.c
          // https://github.com/apple-oss-distributions/Libc/blob/main/sys/statx_np.c
          // https://github.com/apple-oss-distributions/Libc/blob/main/gen/filesec.c
          const errno = acl.symbols.__error();
          if (!errno || !darwinAclDescriptorIsAbsent(descriptor, read.i32(errno))) return false;
          continue;
        }
        try {
          const valid = acl.symbols.acl_valid(descriptor);
          if (valid !== 0) return false;
          const entries: { tag: number; perms: number }[] = [];
          for (let id = 0; ; id = -1) { // ACL_FIRST_ENTRY=0, ACL_NEXT_ENTRY=-1
            const found = acl.symbols.acl_get_entry(descriptor, id, ptr(entry));
            if (found !== 0) {
              const errno = acl.symbols.__error();
              if (!errno || !darwinAclInspectionIsEmpty(valid, found, read.i32(errno))) return false;
              break;
            }
            const entryPointer = read.ptr(ptr(entry)) as import("bun:ffi").Pointer;
            if (!entryPointer || acl.symbols.acl_get_tag_type(entryPointer, ptr(tag)) !== 0
              || acl.symbols.acl_get_permset(entryPointer, ptr(permset)) !== 0) return false;
            const permissions = read.ptr(ptr(permset)) as import("bun:ffi").Pointer;
            if (!permissions) return false;
            let perms = 0;
            for (const permission of DARWIN_ACL_MUTATION_PERMISSIONS) {
              const granted = acl.symbols.acl_get_perm_np(permissions, permission);
              if (granted !== 0 && granted !== 1) return false;
              if (granted === 1) perms |= permission;
            }
            entries.push({ tag: tag.readInt32LE(), perms });
          }
          if (!darwinAclEntriesAreSafe(entries)) return false;
        } finally { if (acl.symbols.acl_free(descriptor) !== 0) return false; }
      } finally { closeSync(fd); }
    }
    const core = dlopen("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation", {
      CFStringCreateWithCString: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32], returns: FFIType.ptr },
      CFPreferencesAppValueIsForced: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.bool },
      CFRelease: { args: [FFIType.ptr], returns: FFIType.void },
    });
    library = core;
    const strings = ["com.openai.codex", "config_toml_base64", "requirements_toml_base64"].map(value => Buffer.from(value + "\0"));
    const refs = strings.map(value => core.symbols.CFStringCreateWithCString(null, ptr(value), 0x08000100));
    try {
      if (refs.some(value => !value)) return false;
      return !core.symbols.CFPreferencesAppValueIsForced(refs[1]!, refs[0]!)
        && !core.symbols.CFPreferencesAppValueIsForced(refs[2]!, refs[0]!);
    } finally { for (const ref of refs) if (ref) core.symbols.CFRelease(ref); }
  } catch { return false; }
  finally { library?.close(); aclLibrary?.close(); }
}

/** Excludes other-user writers; it cannot isolate processes with the same user identity. */
export function codexLaunchHomeIsOwned(home: string, report?: CodexTokenRefusalReporter): boolean {
  try {
    const directory = ownershipStat(home), config = ownershipStat(join(home, "config.toml"));
    if (!directory.isDirectory() || directory.isSymbolicLink() || !config.isFile() || config.isSymbolicLink()) return false;
    if (process.platform === "win32") {
      return windowsOwnershipCheck(home, false, undefined, report);
    }
    const uid = process.getuid?.();
    if (uid === undefined || [directory, config].some(stat => stat.uid !== uid || (stat.mode & 0o022) !== 0)) return false;
    const paths = new Map<string, OwnershipStat>([[home, directory], [join(home, "config.toml"), config]]);
    for (let parent = dirname(home); ; parent = dirname(parent)) {
      const stat = ownershipStat(parent);
      if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
      if (stat.uid !== uid && stat.uid !== 0) return false;
      // Sticky directories (e.g. /tmp) protect entries owned by this user.
      if ((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0) return false;
      paths.set(parent, stat);
      if (dirname(parent) === parent) break;
    }
    return process.platform !== "darwin" || macHasNoManagedCodexPreferences(paths);
  } catch { return false; }
}
