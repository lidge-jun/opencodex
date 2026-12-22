/**
 * Accurate install-directory writability check for Windows and POSIX self-updates.
 *
 * On Windows, `fs.accessSync(dir, W_OK)` and `stat.mode` check the DOS `FILE_ATTRIBUTE_READONLY`
 * bit instead of effective NTFS ACLs. Windows Explorer routinely sets `FILE_ATTRIBUTE_READONLY`
 * on user-writable folders (as a desktop.ini hint), producing false-positive `EACCES`, while
 * leaving `C:\Program Files\...` without that bit, producing false-negative "writable" answers.
 *
 * Probing with an exclusive temporary file create (`O_CREAT | O_EXCL | O_RDWR`) and immediate
 * unlink tests the actual effective NTFS/POSIX directory write permission without modifying any
 * package file.
 *
 * Plain Node ESM (no Bun APIs): imported by `bin/ocx.mjs`, `src/update/`, and `src/desktop-update/`.
 */
import { randomBytes } from "node:crypto";
import { closeSync, constants, openSync, unlinkSync } from "node:fs";
import { join, win32 } from "node:path";

const PROBE_PREFIX = ".ocx-write-probe-";

function readEnvCaseInsensitive(env, name) {
  if (!env || typeof env !== "object") return undefined;
  if (typeof env[name] === "string" && env[name].trim()) return env[name].trim();
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === target && typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function normalizeWindowsDir(path) {
  return String(path).replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();
}

function isSameOrInsideWindowsDir(root, candidate) {
  const normalizedRoot = normalizeWindowsDir(root);
  const normalizedCandidate = normalizeWindowsDir(candidate);
  if (!normalizedRoot || !normalizedCandidate) return false;
  return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(`${normalizedRoot}\\`);
}

/**
 * True when `dir` is inside a Windows system-managed directory (`Program Files`,
 * `Program Files (x86)`, `Windows` / `SystemRoot`, `ProgramData`) that ordinarily requires
 * administrator elevation to modify.
 */
export function isWindowsSystemInstallDir(dir, env = process.env) {
  if (typeof dir !== "string" || !/^[A-Za-z]:[\\/]/.test(dir)) return false;
  const roots = new Set([
    "C:\\Program Files",
    "C:\\Program Files (x86)",
    "C:\\Windows",
    "C:\\ProgramData",
  ]);
  for (const key of ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "SystemRoot", "windir", "ProgramData"]) {
    const value = readEnvCaseInsensitive(env, key);
    if (value && /^[A-Za-z]:[\\/]/.test(value)) roots.add(value);
  }
  for (const root of roots) {
    if (isSameOrInsideWindowsDir(root, dir)) return true;
  }
  return false;
}

/**
 * Format operator remediation for an unwritable install folder.
 * Distinguishes protected Windows system directories from user-space folders owned by another account.
 */
export function installDirWriteRemediation({ code, systemDir, platform = process.platform }) {
  const tag = typeof code === "string" && code ? code : "EACCES";
  if (code === "ENOENT" || code === "ENOTDIR") {
    return `The install folder could not be accessed (${tag}): check the installation path and reinstall OpenCodex if needed.`;
  }
  if (tag !== "EACCES" && tag !== "EPERM" && tag !== "EROFS") {
    return `Writing to the install folder failed (${tag}): resolve that error, then update it again.`;
  }
  if (platform === "win32" && systemDir) {
    return `This user cannot write the system install folder (${tag}): run the update from an elevated terminal (Run as administrator), or reinstall OpenCodex in a user-writable folder (for example under %APPDATA%\\npm), then update it again.`;
  }
  return `This user cannot write the install folder (${tag}): update it as that folder's owner${platform === "win32" ? " (or from an elevated terminal)" : ""}, or reinstall it in a folder this user owns, then update it again.`;
}

/**
 * Verify that the current process can actually create and remove a file in `dir`.
 * Never inspects `FILE_ATTRIBUTE_READONLY` or POSIX `stat.mode` bits.
 */
export function probeInstallDirectoryWritable(dir, options = {}, open = openSync, close = closeSync, remove = unlinkSync) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const pathJoin = options.join ?? (platform === "win32" && /^[A-Za-z]:[\\/]/.test(String(dir)) ? win32.join : join);
  const systemDir = platform === "win32" && isWindowsSystemInstallDir(dir, env);
  const probeName = `${PROBE_PREFIX}${process.pid}-${(options.nonce ?? (() => randomBytes(6).toString("hex")))()}.tmp`;
  const probePath = pathJoin(dir, probeName);
  const flags = constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = open(probePath, flags, 0o600);
  } catch (error) {
    const code = typeof error?.code === "string" ? error.code : "EACCES";
    return {
      ok: false,
      dir,
      code,
      systemDir,
      message: installDirWriteRemediation({ code, systemDir, platform }),
    };
  }
  let closeError;
  try { close(fd); } catch (error) { closeError = error; }
  let unlinkError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try { remove(probePath); unlinkError = undefined; break; }
    catch (error) {
      if (error?.code === "ENOENT") { unlinkError = undefined; break; }
      unlinkError = error;
    }
  }
  if (closeError || unlinkError) {
    const error = closeError ?? unlinkError;
    const code = typeof error?.code === "string" ? error.code : "EIO";
    const closeMessage = closeError ? `Could not close the install directory probe (${code}).` : "";
    const unlinkMessage = unlinkError ? ` Could not remove the probe file; remove it manually: ${probePath}.` : "";
    return { ok: false, dir, code, systemDir, message: `${closeMessage}${unlinkMessage}`.trim() };
  }
  return { ok: true, dir };
}
