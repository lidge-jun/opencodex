/**
 * Directory identities in the form ocx-child records them (native/ocx-child/src/directory_identity.rs).
 *
 * An ownership record holds a u64 volume and a 16-byte file id. On Windows they come from
 * FILE_ID_INFO. Node's stat reads an older structure there, with a 32-bit volume serial and a
 * 64-bit file index, so its answer cannot be compared with a record. Plain ESM without Bun APIs:
 * the Node launcher loads this module during a rollback.
 */
import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import { win32 } from "node:path";
import { trustedWindowsSystemDirectory } from "../service/desktop-supervision.mjs";
import { probeSpawnSync } from "./mutation-guard.mjs";

const U64_MAX = (1n << 64n) - 1n;
const FILE_ID_INFO_BYTES = 24;
/** Starting PowerShell and compiling the declaration take seconds on a busy host. */
const WINDOWS_IDENTITY_TIMEOUT_MS = 30_000;

/** JSON.parse with every number kept as its source text: "n" marks a number, "s" a string or a key. */
function parseWithNumberText(text) {
  JSON.parse(text);
  return JSON.parse(text.replace(/"((?:[^"\\]|\\.)*)"|-?\d[\d.eE+-]*/g,
    (token, string) => string === undefined ? '"n' + token + '"' : '"s' + string + '"'));
}

function unsignedInteger(value, max) {
  const digits = typeof value === "string" ? /^n(0|[1-9]\d{0,19})$/.exec(value)?.[1] : undefined;
  const number = digits === undefined ? undefined : BigInt(digits);
  return number !== undefined && number <= max ? number : undefined;
}

function recordedIdentity(value) {
  const volume = unsignedInteger(value?.svolume, U64_MAX);
  if (volume === undefined || !Array.isArray(value.sfileId) || value.sfileId.length !== 16) return null;
  const bytes = value.sfileId.map(byte => unsignedInteger(byte, 255n));
  return bytes.includes(undefined) ? null : { volume, fileId: Buffer.from(bytes.map(Number)).toString("hex") };
}

/**
 * Both identities of a Codex home ownership record. They are read from the record's own bytes, because
 * JSON.parse rounds a volume above 2^53. An identity that is not exactly a u64 and 16 bytes is null.
 */
export function ownerRecordIdentities(bytes) {
  const record = parseWithNumberText(Buffer.from(bytes).toString("utf8"));
  return { opencodexHome: recordedIdentity(record?.sopencodexHomeIdentity), codexHome: recordedIdentity(record?.scodexHomeIdentity) };
}

export function sameDirectoryIdentity(left, right) {
  return Boolean(left && right) && left.volume === right.volume && left.fileId === right.fileId;
}

/** A recorded Windows path without the verbatim prefix that Rust's canonicalize adds. */
export function withoutVerbatimPrefix(path) {
  return path.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
}

function posixIdentity(path, stat) {
  const info = stat(path, { bigint: true });
  if (!info.isDirectory()) throw new Error("expected a directory");
  // Node returns both fields as signed 64-bit integers; the record holds them unsigned.
  const fileId = Buffer.alloc(16);
  fileId.writeBigUInt64LE(BigInt.asUintN(64, info.ino));
  return { volume: BigInt.asUintN(64, info.dev), fileId: fileId.toString("hex") };
}

const WINDOWS_API = '[DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);'
  + ' [DllImport("kernel32.dll", SetLastError=true)] public static extern bool GetFileInformationByHandleEx(Microsoft.Win32.SafeHandles.SafeFileHandle handle, int infoClass, [Out] byte[] info, uint size);';

/** Paths travel as Base64, so neither quoting nor the console code page can change them. */
function windowsIdentityScript(paths) {
  const encoded = paths.map(path => "'" + Buffer.from(win32.toNamespacedPath(path), "utf8").toString("base64") + "'");
  return [
    "$ErrorActionPreference='Stop'",
    "$PSModuleAutoLoadingPreference='None'",
    "Import-Module ([IO.Path]::Combine($PSHOME,'Modules','Microsoft.PowerShell.Utility','Microsoft.PowerShell.Utility.psd1')) -Force",
    "$api=Microsoft.PowerShell.Utility\\Add-Type -Namespace Ocx -Name DirectoryIdentity -PassThru -MemberDefinition '" + WINDOWS_API + "'",
    "foreach ($item in @(" + encoded.join(",") + ")) { $path=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($item))",
    // FILE_READ_ATTRIBUTES; share all; OPEN_EXISTING; FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT.
    "$handle=$api::CreateFileW($path,0x80,7,[IntPtr]::Zero,3,0x02200000,[IntPtr]::Zero)",
    "if ($handle.IsInvalid) { throw 'cannot open directory' }",
    // FileAttributeTagInfo: a directory that is not a reparse point, as ocx-child requires.
    "try { $tag=[byte[]]::new(8); if (-not $api::GetFileInformationByHandleEx($handle,9,$tag,8)) { throw 'cannot inspect directory' }",
    "if (([BitConverter]::ToUInt32($tag,0) -band 0x410) -ne 0x10) { throw 'expected a directory' }",
    // FileIdInfo: FILE_ID_INFO, a 64-bit volume serial and a 128-bit file id.
    "$id=[byte[]]::new(24); if (-not $api::GetFileInformationByHandleEx($handle,18,$id,24)) { throw 'cannot inspect directory identity' }",
    "[Console]::Out.WriteLine([BitConverter]::ToString($id)) } finally { $handle.Dispose() } }",
  ].join("; ");
}

function windowsIdentities(paths, { spawnProbe = probeSpawnSync, systemDirectory = trustedWindowsSystemDirectory }) {
  const system = systemDirectory();
  const root = win32.dirname(system);
  // PSModulePath stays out: the one of a PowerShell 7 parent makes 5.1 load modules it cannot run.
  const temp = process.env.TEMP || tmpdir();
  const env = { SystemRoot: root, WINDIR: root, PATH: system, PATHEXT: ".COM;.EXE;.BAT;.CMD", TEMP: temp, TMP: temp };
  const result = spawnProbe(win32.join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NoLogo", "-NonInteractive", "-Command", windowsIdentityScript(paths)],
    { encoding: "utf8", env, timeout: WINDOWS_IDENTITY_TIMEOUT_MS, maxBuffer: 64 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  if (result.error || result.status !== 0) throw new Error("the Windows directory identity query failed");
  const lines = String(result.stdout ?? "").trim().split(/\r?\n/);
  if (lines.length !== paths.length) throw new Error("the Windows directory identity query returned an incomplete answer");
  return lines.map(line => {
    if (!/^[0-9A-F]{2}(?:-[0-9A-F]{2}){23}$/.test(line)) throw new Error("the Windows directory identity query returned a malformed answer");
    const info = Buffer.from(line.replaceAll("-", ""), "hex");
    const fileId = info.toString("hex", 8, FILE_ID_INFO_BYTES);
    // A file system without file ids answers with one of these, which then names every directory.
    if (/^(?:0+|f+)$/.test(fileId)) throw new Error("the file system reports no directory identity");
    return { volume: info.readBigUInt64LE(0), fileId };
  });
}

/** The current identities of the given directories, in order. Throws when one of them cannot be read. */
export function readDirectoryIdentities(paths, deps = {}) {
  if ((deps.platform ?? process.platform) === "win32") return windowsIdentities(paths, deps);
  return paths.map(path => posixIdentity(path, deps.stat ?? statSync));
}
