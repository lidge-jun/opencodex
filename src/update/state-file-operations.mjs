import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, toNamespacedPath } from "node:path";
import { icaclsNamesPath } from "../lib/icacls-output.mjs";
import { trustedWindowsSystemDirectory } from "../service/desktop-supervision.mjs";

export function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function syncDirectory(path) {
  if (process.platform === "win32") return;
  let fd;
  try { fd = openSync(path, "r"); fsyncSync(fd); }
  catch (error) { if (!["EINVAL", "ENOTSUP", "EBADF"].includes(error?.code)) throw error; }
  finally { if (fd !== undefined) closeSync(fd); }
}

export function syncDirectoryChain(root, path) {
  let current = path;
  for (;;) {
    syncDirectory(current);
    if (current === root || dirname(current) === current) return;
    current = dirname(current);
  }
}

function defaultStateFailure(message, code) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

export function applyWindowsPrivateAcl(path, aclDeadline = Date.now() + 10_000, fail = defaultStateFailure) {
  if (process.platform !== "win32") return;
  const targetPath = toNamespacedPath(resolve(path));
  const trustedSystem32 = realpathSync(resolve(trustedWindowsSystemDirectory()));
  if (basename(trustedSystem32).toLowerCase() !== "system32") fail("Windows system directory is not trusted", "EACL");
  const executable = name => {
    const target = join(trustedSystem32, name);
    let stat;
    try { stat = lstatSync(target); } catch { fail(`Windows ACL tool is unavailable: ${name}`, "EACL"); }
    if (!stat?.isFile() || stat.isSymbolicLink()) fail(`Windows ACL tool is not a regular file: ${name}`, "EACL");
    return target;
  };
  const statusDetail = result => {
    const parts = [];
    if (Number.isInteger(result.status)) parts.push(`exit ${result.status}`);
    if (typeof result.signal === "string" && /^[A-Z0-9_]+$/.test(result.signal)) parts.push(`signal ${result.signal}`);
    const code = typeof result.error?.code === "string" && /^[A-Z0-9_]+$/.test(result.error.code) ? result.error.code : null;
    if (code) parts.push(`error ${code}`);
    else if (result.error) parts.push("spawn error");
    return parts.length ? ` (${parts.join(", ")})` : "";
  };
  const run = (name, args, label = name) => {
    const remaining = aclDeadline - Date.now();
    if (remaining <= 0) fail("Windows ACL operation exceeded its deadline", "EACL");
    const result = spawnSync(executable(name), args, { encoding: "utf8", timeout: remaining, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    if (result.error || result.status !== 0) fail(`Windows ACL command failed: ${label}${statusDetail(result)}`, "EACL");
    return String(result.stdout ?? "");
  };
  const findSid = sid => {
    const remaining = aclDeadline - Date.now();
    if (remaining <= 0) fail("Windows ACL operation exceeded its deadline", "EACL");
    const result = spawnSync(executable("icacls.exe"), [targetPath, "/findsid", `*${sid}`], { encoding: "utf8", timeout: remaining, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    if (result.error || result.status !== 0) fail(`Windows ACL SID verification failed${statusDetail(result)}`, "EACL");
    return icaclsNamesPath(String(result.stdout ?? ""), targetPath);
  };
  const removeSid = sid => {
    const remaining = aclDeadline - Date.now();
    if (remaining <= 0) fail("Windows ACL operation exceeded its deadline", "EACL");
    const result = spawnSync(executable("icacls.exe"), [targetPath, "/remove:g", `*${sid}`], { encoding: "utf8", timeout: remaining, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    if (result.error || !Number.isInteger(result.status)) fail(`Windows ACL removal failed${statusDetail(result)}`, "EACL");
    if (result.status !== 0 && findSid(sid)) fail(`Windows ACL broad grant remains${statusDetail(result)}`, "EACL");
  };
  const identity = run("whoami.exe", ["/user", "/fo", "csv", "/nh"]).match(/S-\d-\d+(?:-\d+)+/i)?.[0];
  if (!identity) fail("Windows user SID is unavailable", "EACL");
  run("icacls.exe", [targetPath, "/inheritance:r"], "icacls.exe /inheritance:r");
  const grant = statSync(targetPath).isDirectory() ? `*${identity}:(OI)(CI)(F)` : `*${identity}:(F)`;
  run("icacls.exe", [targetPath, "/grant:r", grant], "icacls.exe /grant:r");
  for (const sid of ["S-1-1-0", "S-1-5-32-545", "S-1-5-11"]) removeSid(sid);
  if (!findSid(identity)) fail("Windows ACL owner grant could not be verified", "EACL");
  if (["S-1-1-0", "S-1-5-32-545", "S-1-5-11"].some(findSid)) fail("Windows ACL broad grant remains", "EACL");
}

export function writeStateFile({ root, path, bytes, mode = 0o600, privateAcl = false, aclDeadline, fail }) {
  if (root) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    syncDirectoryChain(root, dirname(path));
  }
  const temp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  const fd = openSync(temp, "wx", mode);
  try {
    if (privateAcl) applyWindowsPrivateAcl(temp, aclDeadline, fail);
    if (process.platform !== "win32") chmodSync(temp, mode & 0o7777);
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(temp, path);
  syncDirectory(dirname(path));
}
