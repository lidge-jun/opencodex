import { AsyncLocalStorage } from "node:async_hooks";
import { resolveWindowsCurrentSid } from "../codex/windows-current-sid";
import { waitForSubprocessExit } from "./bounded-subprocess";
import { resolveTrustedWindowsPowerShellExe } from "./windows-elevation";
import type { WindowsPermissionRead } from "./windows-file-permissions";
import { plainWindowsDrivePath, windowsHeldPermissionReader } from "./windows-held-permissions";

export interface WindowsPrivateEntry {
  path: string;
  directory: boolean;
}
/**
 * Per-entry verification policy for {@link windowsEntriesAclMatches}.
 *
 * - "private" (default): the exact hardened-object rule — protected DACL, owner is the
 *   serving token (or Administrators only for an enabled elevated owner), and the only
 *   grantees are the token user with Full Control plus SYSTEM/Administrators.
 * - "private-runtime-directory": the same DACL rule, for directories only; an
 *   Administrators owner also qualifies when that group is enabled in the token,
 *   independently of the token's default owner. Secret-file/pairing policy is unchanged.
 * - "write-private": the POSIX mode&022==0 analog for objects we did NOT create — the
 *   serving token or a kernel-equivalent owner (SYSTEM, Administrators, TrustedInstaller)
 *   must own the object, and no grantee outside the trusted write set may hold write,
 *   create, delete or DACL/owner control, including inherit-only templates for
 *   children this process may create. Read grants to anyone are fine. An inherit-only
 *   CREATOR OWNER template (the stock Program Files ACL) is also fine: it is replaced by
 *   the creator of each new child, who already needed create rights on this object.
 * - "trusted-ancestry": the POSIX uid∈{euid,0} + non-shared-writable ancestor analog.
 *   The owner must be the serving token or a kernel-equivalent owner (SYSTEM,
 *   Administrators, TrustedInstaller — each can already take ownership of any object,
 *   so an ACL entry grants them nothing they lack). Untrusted grantees get read access
 *   only, except that an admin-owned ancestor may grant broad create-only rights
 *   (FILE_ADD_FILE / FILE_ADD_SUBDIRECTORY without delete or write-existing): that is
 *   the closest NTFS analog of a root-owned sticky directory such as C:\, whose stock
 *   ACL grants Authenticated Users add-subdirectory while refusing every other write.
 *   This policy checks existing ancestors only and ignores inherit-only templates;
 *   callers must use write-private or the stricter private policy for every direct
 *   parent of a new child.
 * - "machine-write-private" and "machine-trusted-ancestry": the corresponding
 *   confined policies with ownership and writes restricted to the kernel-equivalent
 *   SIDs. A durable machine runtime also requires each ancestor to prevent
 *   untrusted creation, including while an installation is absent or being replaced.
 */
export type WindowsAclPolicy = "private" | "private-runtime-directory" | "write-private" | "trusted-ancestry"
  | "machine-write-private" | "machine-trusted-ancestry";
export interface WindowsAclEntry extends WindowsPrivateEntry {
  readonly policy?: WindowsAclPolicy;
}
export interface WindowsOwnerAclResult {
  success: boolean;
  timedOut: boolean;
  stdout: string | Uint8Array;
}
export type WindowsOwnerAclRunner = (entries: readonly WindowsPrivateEntry[], timeoutMs: number) => WindowsOwnerAclResult;
export type WindowsOwnerAclAsyncRunner = (entries: readonly WindowsAclEntry[], timeoutMs: number) => Promise<WindowsOwnerAclResult>;

export const WINDOWS_OWNER_ACL_TIMEOUT_MS = 5_000;
const SID = /^S-1-\d+(?:-\d+)+$/i;
const ADMINISTRATORS = "S-1-5-32-544";
const PRIVILEGED_GRANTEES = new Set(["S-1-5-18", ADMINISTRATORS]); // LocalSystem, BUILTIN\Administrators
const PRIVATE_DACL_FLAGS = 0x1004; // DiscretionaryAclPresent | DiscretionaryAclProtected
const FULL_CONTROL = 2032127;
/** TrustedInstaller owns Windows component trees; it can already take ownership of any object. */
const TRUSTED_INSTALLER = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
/** Grantees a confined/ancestor policy treats as capable of anything already. */
const TRUSTED_WRITE_SIDS = new Set(["S-1-5-18", ADMINISTRATORS, TRUSTED_INSTALLER]);
/** Owners acceptable for an ancestor (POSIX uid 0 analogs). */
const TRUSTED_ANCESTOR_OWNERS = new Set(["S-1-5-18", ADMINISTRATORS, TRUSTED_INSTALLER]);
/** Admin-owned ancestors may carry broad create-only grants (the C:\ Authenticated-Users pattern). */
const STICKY_OWNERS = TRUSTED_ANCESTOR_OWNERS;

// Access-mask bits (unsigned 32-bit). Read-side grants any entry may hold without
// weakening confinement; create bits only a trusted-owner ancestor may share broadly;
// everything else counts as write and is confined to the trusted set.
const READ_MASK = 0x80000000 /* GENERIC_READ */ | 0x20000000 /* GENERIC_EXECUTE */
  | 0x100000 /* SYNCHRONIZE */ | 0x20000 /* READ_CONTROL */
  | 0x80 /* FILE_READ_ATTRIBUTES */ | 0x20 /* FILE_EXECUTE/TRAVERSE */
  | 0x8 /* FILE_READ_EA */ | 0x1 /* FILE_READ_DATA/LIST */;
const CREATE_MASK = 0x4 /* FILE_APPEND_DATA/ADD_SUBDIRECTORY */ | 0x2 /* FILE_WRITE_DATA/ADD_FILE */;
const INHERIT_ONLY_ACE = 0x8;
/** CREATOR OWNER: on an inherit-only template it stands for whoever creates the child. */
const CREATOR_OWNER = "S-1-3-0";

// This script is constant. Literal paths are environment data, never PowerShell source.
// Read the descriptor through .NET (Owner, Group and Access, as Get-Acl does). Get-Acl is a module-autoloaded
// cmdlet: PowerShell 5.1 resolves it through the per-profile module analysis cache, and with a fresh or
// redirected LOCALAPPDATA that rebuild scans every PSModulePath module and can outlast the inspection budget
// (hosted Windows runners: the pairing CLI timed out at 30 s). Every call below is a .NET member, so nothing
// autoloads and no module on PSModulePath can shadow the read. GetAccessRules projects away unsupported ACE details, so the
// ACEs are read from the serialized descriptor instead. .NET canonicalizes it first: compatible entries for the
// same principal merge and entries that grant nothing drop, but another principal's entry is never folded into
// the user's, and the owner is untouched. The policy is therefore the effective DACL, not the on-disk bytes.
const ACL_SCRIPT = String.raw`
$ErrorActionPreference='Stop'
try {
  # ASCII has no preamble, so a UTF-8 console code page cannot prefix the protocol with a BOM.
  try { [Console]::OutputEncoding=[System.Text.Encoding]::ASCII } catch { $encodingUnchanged=$true }
  $countText=[Environment]::GetEnvironmentVariable('OCX_ACL_COUNT')
  if ($countText -notmatch '^[1-9][0-9]*$') { throw 'count' }
  $count=[int]$countText
  $identity=[System.Security.Principal.WindowsIdentity]::GetCurrent()
  $principal=[System.Security.Principal.WindowsPrincipal]::new($identity)
  $administrators=[System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
  $enabled=$principal.IsInRole($administrators)
  [Console]::WriteLine(('U|{0}|{1}|{2}' -f $identity.User.Value,$identity.Owner.Value,$enabled))
  $sections=[System.Security.AccessControl.AccessControlSections]'Owner,Group,Access'
  for ($i=0; $i -lt $count; $i++) {
    if ([Environment]::GetEnvironmentVariable('OCX_ACL_STDIN') -eq '1') {
      $path=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))
    } else { $path=[Environment]::GetEnvironmentVariable(('OCX_ACL_PATH_{0}' -f $i)) }
    if ([string]::IsNullOrEmpty($path)) { throw 'path' }
    if ([System.IO.Directory]::Exists($path)) { $acl=[System.Security.AccessControl.DirectorySecurity]::new($path, $sections) }
    else { $acl=[System.Security.AccessControl.FileSecurity]::new($path, $sections) }
    $acls=@($acl)
    if ($acls.Count -ne 1) { throw 'acl' }
    $bytes=$acls[0].GetSecurityDescriptorBinaryForm()
    $raw=[System.Security.AccessControl.RawSecurityDescriptor]::new([byte[]]$bytes, 0)
    $aceCount=-1
    if ($null -ne $raw.DiscretionaryAcl) { $aceCount=$raw.DiscretionaryAcl.Count }
    [Console]::WriteLine(('E|{0}|{1}|{2}|{3}' -f $i,$raw.Owner.Value,[int]$raw.ControlFlags,$aceCount))
    if ($null -ne $raw.DiscretionaryAcl) {
      foreach ($ace in $raw.DiscretionaryAcl) {
        if ($ace -is [System.Security.AccessControl.CommonAce]) {
          [Console]::WriteLine(('A|{0}|{1}|{2}|{3}|{4}|{5}' -f $i,[int]$ace.AceType,[int]$ace.AceFlags,[int]$ace.AccessMask,$ace.SecurityIdentifier.Value,$ace.IsCallback))
        } else {
          [Console]::WriteLine(('A|{0}|{1}|X' -f $i,[int]$ace.AceType))
        }
      }
    }
  }
  [Console]::WriteLine('END')
  exit 0
} catch { exit 3 }
`;
const ENCODED_ACL_SCRIPT = Buffer.from(ACL_SCRIPT, "utf16le").toString("base64");

/** Above this many paths the script reads them from stdin, keeping one process for a whole tree. */
const ACL_ENV_PATH_LIMIT = 16;

function defaultWindowsOwnerAclRunner(entries: readonly WindowsPrivateEntry[], timeoutMs: number): WindowsOwnerAclResult {
  const viaStdin = entries.length > ACL_ENV_PATH_LIMIT;
  const env: Record<string, string | undefined> = { ...process.env, OCX_ACL_COUNT: String(entries.length), OCX_ACL_STDIN: viaStdin ? "1" : "0" };
  if (!viaStdin) for (let i = 0; i < entries.length; i++) env[`OCX_ACL_PATH_${i}`] = entries[i]!.path;
  // Base64 lines are data, as in the async runner; no path text becomes PowerShell source.
  const input = viaStdin ? Buffer.from(entries.map(entry => Buffer.from(entry.path, "utf8").toString("base64")).join("\n") + "\n") : undefined;
  const result = Bun.spawnSync([
    resolveTrustedWindowsPowerShellExe(), "-NoLogo", "-NoProfile", "-NonInteractive",
    "-ExecutionPolicy", "Bypass", "-EncodedCommand", ENCODED_ACL_SCRIPT,
  ], {
    env, stdin: input ?? "ignore", stdout: "pipe", stderr: "ignore",
    timeout: timeoutMs, windowsHide: true,
  });
  return { success: result.success, timedOut: result.exitedDueToTimeout ?? false, stdout: result.stdout ?? new Uint8Array() };
}
let ownerAclRunner: WindowsOwnerAclRunner = defaultWindowsOwnerAclRunner;
/** Test-only access to the real subprocess runner, for native diagnostics. */
export const windowsOwnerAclDefaultRunnerForTests: WindowsOwnerAclRunner = defaultWindowsOwnerAclRunner;

export function setWindowsOwnerAclRunnerForTests(runner: WindowsOwnerAclRunner | null): void {
  ownerAclRunner = runner ?? defaultWindowsOwnerAclRunner;
}

/** Parsed ACE record; opaque marks the four-field non-CommonAce marker the policy cannot evaluate. */
interface ParsedAce {
  readonly opaque: boolean;
  readonly type: number | null;
  readonly flags: number | null;
  readonly mask: number | null;
  readonly sid: string | null;
  readonly callback: boolean | null;
  readonly malformed: boolean;
  readonly raw: readonly string[];
}
interface ParsedEntry {
  readonly owner: string;
  readonly controlFlags: number;
  /** null when the object reported a NULL DACL, which grants Everyone full access. */
  readonly aces: readonly ParsedAce[] | null;
}
interface ParsedAclRun {
  readonly user: string;
  readonly acceptsAdministrators: boolean;
  readonly administratorsEnabled: boolean;
  readonly entries: readonly (ParsedEntry | null)[];
}

/** Shared strict line-protocol parser; per-entry ACE semantics live in the policies. */
function parseAclProtocol(stdout: string | Uint8Array, count: number): ParsedAclRun | null {
  if (count <= 0) return null;
  // The script emits ASCII only. Reject BOMs, NULs, non-ASCII bytes and replacement decoding.
  if (typeof stdout !== "string" && stdout.some(byte => byte > 127)) return null;
  const text = typeof stdout === "string" ? stdout : Buffer.from(stdout).toString("ascii");
  if (/[^\x20-\x7e\r\n]/.test(text)) return null;
  const normalized = text.replace(/\r\n/g, "\n");
  if (normalized.includes("\r")) return null;
  const lines = (normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized).split("\n");
  if (lines.at(-1) !== "END") return null;
  const token = lines[0]!.split("|");
  if (token.length !== 4 || token[0] !== "U" || !SID.test(token[1]!) || !SID.test(token[2]!)
    || (token[3] !== "True" && token[3] !== "False")) return null;
  const entries: (ParsedEntry | null)[] = [];
  let at = 1;
  for (let i = 0; i < count; i++) {
    const entry = (lines[at++] ?? "").split("|");
    // ACE count is unbounded for confined policies: ancestors legitimately carry many entries.
    // -1 is the NULL-DACL marker (no ACE lines follow); the private policy still refuses it below.
    if (entry.length !== 5 || entry[0] !== "E" || entry[1] !== String(i) || !SID.test(entry[2]!)
      || !/^(0|[1-9]\d{0,4})$/.test(entry[3]!) || !/^(-1|0|[1-9]\d{0,3})$/.test(entry[4]!)) return null;
    const owner = entry[2]!.toUpperCase();
    const controlFlags = Number(entry[3]);
    const aceCount = Number(entry[4]);
    if (aceCount === -1) {
      // NULL DACL: the script emits count -1 and no ACE lines. It grants Everyone full access.
      entries.push({ owner, controlFlags, aces: null });
      continue;
    }
    const aces: ParsedAce[] = [];
    for (let k = 0; k < aceCount; k++) {
      const raw = (lines[at++] ?? "").split("|");
      if (raw.length === 4 && raw[0] === "A" && raw[1] === String(i) && raw[3] === "X" && /^\d+$/.test(raw[2]!)) {
        aces.push({ opaque: true, type: Number(raw[2]), flags: null, mask: null, sid: null, callback: null, malformed: false, raw });
      } else if (raw.length === 7 && raw[0] === "A" && raw[1] === String(i) && /^-?\d+$/.test(raw[2]!)
        && /^\d+$/.test(raw[3]!) && /^-?\d+$/.test(raw[4]!) && SID.test(raw[5]!)
        && (raw[6] === "True" || raw[6] === "False")) {
        aces.push({ opaque: false, type: Number(raw[2]), flags: Number(raw[3]), mask: Number(raw[4]),
          sid: raw[5]!.toUpperCase(), callback: raw[6] === "True", malformed: false, raw });
      } else {
        aces.push({ opaque: false, type: null, flags: null, mask: null, sid: null, callback: null, malformed: true, raw });
      }
    }
    entries.push({ owner, controlFlags, aces });
  }
  if (at !== lines.length - 1) return null;
  return { user: token[1]!.toUpperCase(),
    acceptsAdministrators: token[2]!.toUpperCase() === ADMINISTRATORS && token[3] === "True",
    administratorsEnabled: token[3] === "True",
    entries };
}

/** The exact hardened-object policy; unchanged by the shared parser. */
function privateEntryOk(entry: ParsedEntry | null, directory: boolean, run: ParsedAclRun, allowEnabledAdmin = false): boolean {
  if (!entry || entry.aces === null) return false;
  const flags = entry.controlFlags;
  if (flags > 0xffff || (flags & PRIVATE_DACL_FLAGS) !== PRIVATE_DACL_FLAGS) return false;
  const owner = entry.owner;
  const user = run.user;
  if (owner !== user && !(owner === ADMINISTRATORS
    && (run.acceptsAdministrators || (allowEnabledAdmin && run.administratorsEnabled)))) return false;
  // The serving account needs its own Full Control entry. SYSTEM and Administrators may also hold plain
  // allow entries: LocalSystem and an elevated administrator can already take ownership of any object, and a
  // filtered administrator token holds Administrators only as deny-only, so the allow entry grants it nothing.
  const grantees = new Set<string>();
  for (const ace of entry.aces) {
    if (ace.opaque || ace.malformed || ace.raw.length !== 7 || ace.raw[2] !== "0"
      || ace.raw[3] !== (directory ? "3" : "0") || !/^[1-9]\d{0,9}$/.test(ace.raw[4]!)
      || ace.callback !== false) return false;
    const grantee = ace.sid!;
    if (grantees.has(grantee)) return false;
    grantees.add(grantee);
    if (grantee === user ? ace.raw[4] !== String(FULL_CONTROL) : !PRIVILEGED_GRANTEES.has(grantee)) return false;
  }
  return grantees.has(user);
}

/**
 * Confined-write and trusted-ancestry policies for objects this process did not create.
 *
 * Deny ACEs are permitted because they can only remove access; allow ACEs must be
 * ordinary non-callback CommonAce entries. Write-private also checks inherit-only
 * templates: newly created children receive those grants before hardening. Existing
 * trusted ancestors are not creation parents; each descendant is checked separately.
 */
function confinedEntryOk(entry: ParsedEntry | null, run: ParsedAclRun, ancestry: boolean, machineOnly: boolean): boolean {
  if (!entry || entry.aces === null || (entry.controlFlags & 0x4 /* SE_DACL_PRESENT */) === 0) return false;
  if (machineOnly && entry.controlFlags > 0xffff) return false;
  const owner = entry.owner;
  // Trusted ownership is independent of this token's elevation state: the owner
  // controls the DACL, and a kernel-equivalent owner can already take ownership of
  // any object, so accepting it grants nothing. A filtered token must still pass
  // an Administrators-owned profile parent — gating on acceptsAdministrators
  // would refuse the identical, legitimate directory when run non-elevated.
  const owned = (!machineOnly && owner === run.user) || TRUSTED_ANCESTOR_OWNERS.has(owner);
  if (!owned) return false;
  for (const ace of entry.aces) {
    if (ace.malformed || ace.opaque || ace.callback === true || ace.type === null) return false;
    if (ace.flags === null || ace.mask === null || ace.sid === null) return false;
    // PowerShell emits a byte of flags and a signed 32-bit mask; synthetic
    // records can represent the same mask as an unsigned 32-bit number.
    if (machineOnly && (ace.flags > 0x1f || ace.mask < -0x80000000 || ace.mask > 0xffffffff)) return false;
    if (ace.type === 1) continue; // ACCESS_DENIED: removes access, never grants it.
    if (ace.type !== 0) return false; // only ACCESS_ALLOWED records can be evaluated.
    if (ancestry && (ace.flags & INHERIT_ONLY_ACE) !== 0) continue;
    // Each child gets this template as a grant to its own creator, who needed create rights here,
    // and those rights are held only by grantees this loop admits.
    if (ace.sid === CREATOR_OWNER && (ace.flags & INHERIT_ONLY_ACE) !== 0) continue;
    if ((!machineOnly && ace.sid === run.user) || TRUSTED_WRITE_SIDS.has(ace.sid)) continue;
    // Create rights on a sticky trusted ancestor are safe for that ancestor itself,
    // but an inherit-only template would grant them inside a newly created child.
    const createOk = ancestry && !machineOnly && STICKY_OWNERS.has(owner) ? CREATE_MASK : 0;
    const allowed = (READ_MASK | createOk) >>> 0;
    if (((ace.mask >>> 0) & ~allowed) !== 0) return false;
  }
  return true;
}

/** Pure, strict line-protocol parser and owner/effective-DACL policy. No account names or SDDL. */
export function windowsPrivateEntriesAclMatches(stdout: string | Uint8Array, entries: readonly WindowsPrivateEntry[]): boolean {
  if (entries.length === 0) return false;
  const run = parseAclProtocol(stdout, entries.length);
  if (!run) return false;
  return entries.every((entry, index) => privateEntryOk(run.entries[index] ?? null, entry.directory, run));
}

/**
 * Mixed-policy evaluation for a batch of entries, each defaulting to "private".
 * One PowerShell read covers the whole chain (ancestors, config root, store objects)
 * so the ACL snapshot is taken once per operation phase, not per path.
 */
export function windowsEntriesAclMatches(stdout: string | Uint8Array, entries: readonly WindowsAclEntry[]): boolean {
  return firstRefusedWindowsEntry(stdout, entries) === null;
}

/** Index of the first entry its policy refuses, null when all pass, undefined when the read is unusable. */
function firstRefusedWindowsEntry(stdout: string | Uint8Array, entries: readonly WindowsAclEntry[]): number | null | undefined {
  if (entries.length === 0) return undefined;
  const run = parseAclProtocol(stdout, entries.length);
  if (!run) return undefined;
  const refused = entries.findIndex((entry, index) => !entryMatchesPolicy(run.entries[index] ?? null, entry, run));
  return refused === -1 ? null : refused;
}

function entryMatchesPolicy(parsed: ParsedEntry | null, entry: WindowsAclEntry, run: ParsedAclRun): boolean {
  // Runtime roots can predate this token's default owner. Enabled membership is
  // authoritative here; pairing/secret-file admission retains its stricter policy.
  switch (entry.policy) {
    case undefined:
    case "private": return privateEntryOk(parsed, entry.directory, run);
    case "private-runtime-directory": return entry.directory && privateEntryOk(parsed, true, run, true);
    case "write-private": return confinedEntryOk(parsed, run, false, false);
    case "trusted-ancestry": return confinedEntryOk(parsed, run, true, false);
    case "machine-write-private": return confinedEntryOk(parsed, run, false, true);
    case "machine-trusted-ancestry": return entry.directory && confinedEntryOk(parsed, run, true, true);
    default: return false;
  }
}

interface TimeoutScope { count: number; readonly outer?: TimeoutScope }
const timeoutScope = new AsyncLocalStorage<TimeoutScope>();
/** Runs one operation that asks later whether one of its own checks ran out of time. Checks of others do not count. */
export function withWindowsOwnerAclTimeouts<T>(run: () => T): T {
  return timeoutScope.run({ count: 0, outer: timeoutScope.getStore() }, run);
}
/** Whether a check of the surrounding operation did not finish in time. A refusal alone does not say that. */
export const windowsOwnerAclTimedOut = (): boolean => (timeoutScope.getStore()?.count ?? 0) > 0;
function noted(result: WindowsOwnerAclResult): WindowsOwnerAclResult {
  if (result.timedOut) for (let scope = timeoutScope.getStore(); scope; scope = scope.outer) scope.count++;
  return result;
}

/** Reads one descriptor and the account of this process without starting another one. */
export interface WindowsNativeAclSource {
  userSid(): string;
  /** "unknown" unless a file or a folder is at the path, as the caller says, on a local drive and without a link. */
  read(path: string, directory: boolean): WindowsPermissionRead;
  /** Called after a pause, in which folders can change: nothing remembered about them counts any more. */
  forget?(): void;
}
/** For one check. PowerShell drops the inheritance flags of a file, so a file must never pass as a folder here. */
function processAclSource(): WindowsNativeAclSource | null {
  const reader = windowsHeldPermissionReader();
  return reader && { ...reader, userSid: () => resolveWindowsCurrentSid(() => { throw new Error("native account lookup unavailable"); }) };
}
/** Test-only access to the real in-process reader, for a comparison with PowerShell on real files. */
export const windowsProcessAclSourceForTests = processAclSource;
let nativeAclSetupForTests: (() => WindowsNativeAclSource | null) | null = null;
/** A function stands for the setup of the reader too, which then finds no reader when it returns null. */
export function setWindowsNativeAclSourceForTests(source: WindowsNativeAclSource | (() => WindowsNativeAclSource | null) | null): void {
  nativeAclSetupForTests = source === null || typeof source === "function" ? source : () => source;
}

/** The descriptor in the form the PowerShell protocol is parsed to, so both go through the same policies. */
function nativeEntry(read: WindowsPermissionRead): ParsedEntry | null {
  if (typeof read === "string" || read.ownerSid === null || read.list === "missing") return null;
  return {
    owner: read.ownerSid.toUpperCase(),
    controlFlags: 0x8004 | (read.protected ? 0x1000 : 0),
    aces: read.entries.map(entry => {
      const sid = entry.sid.toUpperCase();
      return { opaque: false, type: entry.type, flags: entry.flags, mask: entry.mask | 0, sid, callback: false, malformed: false,
        raw: ["A", "0", String(entry.type), String(entry.flags), String(entry.mask | 0), sid, "False"] };
    }),
  };
}

const NATIVE_BATCH = 64;
/**
 * Whether every entry clearly passes its policy when read in this process. Anything else, also an
 * owner whose rights depend on group membership, is no verdict: PowerShell then reads the whole
 * batch again and decides as before. Yields between batches, so a caller may let other work run.
 * No read starts after the time is over. The caller looks at the same clock next and answers "late".
 */
function* nativeEntriesPass(source: WindowsNativeAclSource, entries: readonly WindowsAclEntry[], left: () => number): Generator<void, boolean, void> {
  try {
    if (!entries.every(entry => plainWindowsDrivePath(entry.path))) return false;
    const run: ParsedAclRun = { user: source.userSid().toUpperCase(), acceptsAdministrators: false, administratorsEnabled: false, entries: [] };
    for (let i = 0; i < entries.length; i++) {
      if (i > 0 && i % NATIVE_BATCH === 0) { yield; source.forget?.(); }
      if (left() <= 0) return false;
      if (!entryMatchesPolicy(nativeEntry(source.read(entries[i]!.path, entries[i]!.directory)), entries[i]!, run)) return false;
    }
    return true;
  } catch { return false; }
}
/**
 * "late" when reading alone took longer than a check may take. That is a failed check, as in PowerShell, and counts
 * as one that ran out of time. Otherwise PowerShell gets what is left, so both together stay within the limit.
 */
type NativeAclVerdict = { answer: "pass" | "late" } | { answer: "undecided"; leftMs: number };
const checkLimit = (timeoutMs: number): number => Math.min(WINDOWS_OWNER_ACL_TIMEOUT_MS, timeoutMs);
const timeLeft = (limitMs: number): (() => number) => { const started = performance.now(); return () => limitMs - (performance.now() - started); };
const late = (): NativeAclVerdict => { noted({ success: false, timedOut: true, stdout: "" }); return { answer: "late" }; };
const undecided = (leftMs: number): NativeAclVerdict => ({ answer: "undecided", leftMs: Math.max(1, Math.floor(leftMs)) });
/** The reader and its clock, or the verdict when there is no reader. */
function nativeStart(runnerIsInjected: boolean, timeoutMs: number): { source: WindowsNativeAclSource; left: () => number } | NativeAclVerdict {
  const limitMs = checkLimit(timeoutMs);
  // An injected runner stands for the whole read, so the real files are not looked at behind it.
  if (runnerIsInjected && !nativeAclSetupForTests) return undecided(limitMs);
  // The clock runs during the setup too: the first reader in a process loads Windows libraries.
  const left = timeLeft(limitMs), source = (nativeAclSetupForTests ?? processAclSource)(), leftMs = left();
  return source ? { source, left } : leftMs > 0 ? undecided(leftMs) : late();
}
/** The next batch, unless the time is over already: other work can take long while an asynchronous check waits. */
function nativeStep(steps: Generator<void, boolean, void>, left: () => number): NativeAclVerdict | null {
  if (left() <= 0) return late();
  const step = steps.next(), leftMs = left();
  if (leftMs <= 0) return late();
  return !step.done ? null : step.value ? { answer: "pass" } : undecided(leftMs);
}
function nativeVerdict(runnerIsInjected: boolean, entries: readonly WindowsAclEntry[], timeoutMs: number): NativeAclVerdict {
  const start = nativeStart(runnerIsInjected, timeoutMs);
  if ("answer" in start) return start;
  const { source, left } = start, steps = nativeEntriesPass(source, entries, left);
  for (;;) { const verdict = nativeStep(steps, left); if (verdict) return verdict; }
}
async function nativeVerdictAsync(runnerIsInjected: boolean, entries: readonly WindowsAclEntry[], timeoutMs: number): Promise<NativeAclVerdict> {
  const start = nativeStart(runnerIsInjected, timeoutMs);
  if ("answer" in start) return start;
  const { source, left } = start, steps = nativeEntriesPass(source, entries, left);
  for (;;) {
    // Before each batch, also the first: callers rely on other work running while they wait here,
    // and nothing is put between the last read and their use of the answer.
    await new Promise<void>(resolve => setImmediate(resolve));
    const verdict = nativeStep(steps, left);
    if (verdict) return verdict;
  }
}

/** Fresh, read-only verification; runner failures never disclose paths, SIDs or ACL output. */
export function verifyWindowsPrivateEntries(entries: readonly WindowsPrivateEntry[], timeoutMs: number): boolean {
  if (entries.length === 0 || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return false;
  const native = nativeVerdict(ownerAclRunner !== defaultWindowsOwnerAclRunner,
    entries.map(({ path, directory }) => ({ path, directory })), timeoutMs);
  if (native.answer !== "undecided") return native.answer === "pass";
  try {
    const result = noted(ownerAclRunner(entries, native.leftMs));
    return result.success && !result.timedOut && windowsPrivateEntriesAclMatches(result.stdout, entries);
  } catch { return false; }
}

/**
 * Async counterpart of the sync runner: the PowerShell read is identical, but the
 * caller's event loop is not held while waiting. This read-only lookup opts out of the
 * post-kill reap wait (`waitForSubprocessExit(..., 0)`: see the helper contract below):
 * on timeout it requests termination and returns `timedOut` without waiting for the
 * kernel to release the child's handles. The late exit/result is ignored and stdout is
 * not read. A stalled Get-Acl child may transiently touch owner, lock or ledger files
 * and keep them busy (for example, causing a markDelete to fail) until the OS reaps it.
 * This bounded availability risk avoids an unbounded caller stall; verification fails
 * closed.
 */
async function defaultWindowsOwnerAclAsyncRunner(
  entries: readonly WindowsAclEntry[],
  timeoutMs: number,
): Promise<WindowsOwnerAclResult> {
  // Whole-tree batches must not overflow Windows' environment block with paths.
  // Base64 lines are data on stdin; no candidate text is PowerShell source.
  const env: Record<string, string | undefined> = { ...process.env, OCX_ACL_COUNT: String(entries.length), OCX_ACL_STDIN: "1" };
  const input = Buffer.from(entries.map(entry => Buffer.from(entry.path, "utf8").toString("base64")).join("\n") + "\n");
  let proc;
  try {
    proc = Bun.spawn([
      resolveTrustedWindowsPowerShellExe(), "-NoLogo", "-NoProfile", "-NonInteractive",
      "-ExecutionPolicy", "Bypass", "-EncodedCommand", ENCODED_ACL_SCRIPT,
    ], {
      env, stdin: input, stdout: "pipe", stderr: "ignore", windowsHide: true,
    });
  } catch {
    return { success: false, timedOut: false, stdout: new Uint8Array() };
  }
  // No post-kill reap wait: that wait exists for children whose still-open handles
  // gate a later removal (the icacls hardening case). This lookup holds no path it
  // must release for the caller's own writes, but its transient Get-Acl handle can
  // touch the verified owner, lock or ledger files, so abandoning a stalled child
  // is not free: while it lingers it can refuse a markDelete and leave the lock
  // busy until the kernel reaps it. That residual availability cost beats an
  // unbounded caller stall — the verdict stays timedOut, the late result is never
  // read, and the runner fails closed. windows-user-principal.ts opts out the
  // same way for its read-only lookup.
  // Drain while the verifier runs. A whole npm tree can fill the pipe before
  // exit; waiting for exit first turns a valid batch into an artificial timeout.
  const reading = proc.stdout ? new Response(proc.stdout).text().catch(() => "") : Promise.resolve("");
  const { exitCode, timedOut } = await waitForSubprocessExit(proc, timeoutMs, 0);
  const stdout = !timedOut ? await reading : "";
  return { success: !timedOut && exitCode === 0, timedOut, stdout };
}
let ownerAclAsyncRunner: WindowsOwnerAclAsyncRunner = defaultWindowsOwnerAclAsyncRunner;

export function setWindowsOwnerAclAsyncRunnerForTests(runner: WindowsOwnerAclAsyncRunner | null): void {
  ownerAclAsyncRunner = runner ?? defaultWindowsOwnerAclAsyncRunner;
}

/** Async mixed-policy verification; runner failures never disclose paths, SIDs or ACL output. */
export async function verifyWindowsEntriesAclAsync(entries: readonly WindowsAclEntry[], timeoutMs: number): Promise<boolean> {
  if (entries.length === 0 || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return false;
  const native = await nativeVerdictAsync(ownerAclAsyncRunner !== defaultWindowsOwnerAclAsyncRunner, entries, timeoutMs);
  if (native.answer !== "undecided") return native.answer === "pass";
  try {
    const result = noted(await ownerAclAsyncRunner(entries, native.leftMs));
    return result.success && !result.timedOut && windowsEntriesAclMatches(result.stdout, entries);
  } catch { return false; }
}
/** Async private-only verification for hardening paths that must yield; every entry uses the "private" policy. */
export async function verifyWindowsPrivateEntriesAsync(entries: readonly WindowsPrivateEntry[], timeoutMs: number): Promise<boolean> {
  return verifyWindowsEntriesAclAsync(entries.map(({ path, directory }) => ({ path, directory, policy: "private" as const })), timeoutMs);
}

/** Synchronous admission/commit boundaries use the identical mixed-policy parser. */
export function verifyWindowsEntriesAcl(entries: readonly WindowsAclEntry[], timeoutMs: number): boolean {
  return refusedWindowsEntry(entries, timeoutMs) === null;
}

/** The same check, naming the refused entry by index: null when all pass, undefined when the ACLs could not be read. */
export function refusedWindowsEntry(entries: readonly WindowsAclEntry[], timeoutMs: number): number | null | undefined {
  if (entries.length === 0 || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return undefined;
  const native = nativeVerdict(ownerAclRunner !== defaultWindowsOwnerAclRunner, entries, timeoutMs);
  if (native.answer !== "undecided") return native.answer === "pass" ? null : undefined;
  try {
    const result = noted(ownerAclRunner(entries, native.leftMs));
    return result.success && !result.timedOut ? firstRefusedWindowsEntry(result.stdout, entries) : undefined;
  } catch { return undefined; }
}
