/**
 * Startup selector for an interrupted update (U-07b).
 *
 * A copy of this one file lives at OPENCODEX_HOME/update/selector.mjs and runs before the service's
 * own launch line, because the installation folder may be missing or broken at that moment. It
 * therefore imports nothing but Node and Bun builtins and behaves the same under both.
 *
 * On its own it only puts the previous version back into an EMPTY slot. Moving a version that could
 * still run, stopping processes and restoring state belong to the injected prepareRollback hook. It
 * never decides against the folders on disk, never acts while the journal owner may be alive, and
 * every unexpected condition exits 0 so that the existing launch line still runs.
 *
 * The journal, the lock and the folder names follow the activation journal contract (schema 1).
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants as fsConstants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync,
  readdirSync, readlinkSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync, writeSync,
} from "node:fs";
import { createRequire } from "node:module";
import { lookup } from "node:dns/promises";
import { connect, createServer, isIP } from "node:net";
import { hostname, networkInterfaces, uptime } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** 0: run the existing launch line. 75: start safe mode instead of it. */
export const SELECTOR_EXIT = Object.freeze({ proceed: 0, safeMode: 75 });
export const SELECTOR_TIMEOUT_MS = 20_000;
/** More unsettled starts than this within the window mean that the version does not start. */
export const START_FAILURE_LIMIT = 3;
export const START_WINDOW_SECONDS = 600;

const OPEN_PHASES = new Set(["activating", "swapped", "probation", "rolling_back"]);
/** Before the staged version is known. No folder has moved, and the record may lack the identity of the new version. */
const EARLY_PHASES = new Set(["pre_snapshot", "pre_spawn"]);
const KNOWN_PHASES = new Set([...OPEN_PHASES, ...EARLY_PHASES, "installed_pending_verification", "verified_committed", "recovery_required", "cancelled", "closed", "committed"]);
/** Steps of a rollback in launcher-update-flow.mjs and lkg.mjs. Each is written after the state restore and right before a move. */
const MOVE_STEPS = new Set(["before-park", "parked", "resume-restore"]);
/** activation-journal.mjs keeps the first start and the latest ones as well, and rejects any other slot. */
const START_ROWS_KEPT = 32;
const START_SLOTS = new Set(["new", "old", "vacant"]);
const LKG_PREFIX = ".ocx-lkg-";
const PREVIOUS_PREFIXES = [LKG_PREFIX, ".ocx-backup-"];
const FAILED_PREFIX = ".ocx-failed-";
const RESTORE_MARK = ".ocx-restore";
/** What a service definition may hold that no program of a preserved version, and no recorded Node, has to see. */
const PRIVATE_VARIABLES = ["OPENCODEX_API_AUTH_TOKEN", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"];
const BUN_BINARY = ["node_modules", "bun", "bin", "bun.exe"];
/** npm leaves a small placeholder at the Bun path until its postinstall ran. */
const BUN_MIN_BYTES = 1_000_000;
const COMPLETE_BUN_BYTES = 10 * 1024 * 1024;
const JOURNAL_MAX_BYTES = 256 * 1024;
const LOCK_MAX_BYTES = 16 * 1024;
const LOCK_LEASE_MS = 15 * 60 * 1000;
const LOCK_WAIT_MS = 1_000;
const EMPTY_CLAIM_MS = 60_000;
const DEFAULT_PORT = 10100;
const PORT_PROBE_MS = 1_500;
const CLAIM_SETTLE_MS = 250;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const START_ID = /^[A-Za-z0-9-]{8,80}$/;
const LINUX_START = /^linux:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}):\d{1,20}$/;
const DARWIN_START = /^darwin:([1-9]\d{0,19}):(?:0|[1-9]\d{0,5})$/;
const WIN32_START = /^win32:([1-9]\d{0,18})$/;

function failure(message, code) { return Object.assign(new Error(message), { code }); }
const missing = error => error?.code === "ENOENT" || error?.code === "ENOTDIR";

function lstatOrNull(path) {
  try { return lstatSync(path); } catch (error) { if (missing(error)) return null; throw error; }
}

/** Proven not to be there, as npm-state-snapshot.mjs asks it: a folder that can be read does not list it. A link that leads nowhere is there. */
function absent(path) {
  try { return !readdirSync(dirname(path)).includes(basename(path)); }
  catch (error) { return error?.code === "ENOTDIR" || (error?.code === "ENOENT" && absent(dirname(path))); }
}

function inside(path, root) {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
}

/**
 * Refuse a link or junction anywhere in a folder path, and on POSIX a folder that another user could
 * swap. A group-writable folder is accepted: whoever may write there can replace the installation anyway. In a parent
 * folder open to everybody, like /tmp, the sticky bit keeps others from replacing what is not theirs.
 */
function assertPlainFolder(path) {
  if (typeof path !== "string" || !isAbsolute(path) || resolve(path) !== path) throw failure("not a plain absolute path: " + path, "ESELECTORPATH");
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  let current = parse(path).root;
  const parts = path.slice(current.length).split(sep).filter(Boolean);
  for (let index = -1; index < parts.length; index += 1) {
    if (index >= 0) current = join(current, parts[index]);
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw failure("link or non-folder in the update path: " + current, "ESELECTORLINK");
    if (uid === undefined) continue;
    const sticky = index < parts.length - 1 && (stat.mode & 0o1000) !== 0;
    if ((stat.uid !== 0 && stat.uid !== uid) || ((stat.mode & 0o002) !== 0 && !sticky)) {
      throw failure("folder is owned or writable by others: " + current, "ESELECTOROWNER");
    }
  }
  return path;
}

function readBounded(path, limit) {
  const before = lstatSync(path);
  if (!before.isFile()) throw failure("not a regular file: " + path, "ESELECTORLINK");
  const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw failure("not a bounded regular file: " + path, "ESELECTORFORMAT");
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) throw failure("file changed while it was read: " + path, "ESELECTORFORMAT");
      offset += count;
    }
    return bytes;
  } finally { closeSync(fd); }
}

/** The JSON object in a file, undefined when it holds anything else, null when there is no file. */
function readObject(path, limit) {
  let bytes;
  try { bytes = readBounded(path, limit); } catch (error) {
    if (missing(error)) return null;
    if (error?.code === "ESELECTORFORMAT") return undefined;
    throw error;
  }
  try {
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch { return undefined; }
}

// ── Process identity ──
// The same rule and formats as src/lib/process-holder.mjs, which a copied file cannot import.

function digest(...parts) { return createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 32); }
function optional(read) { try { return read(); } catch { return undefined; } }

function rootOverlayUpperdir(mountinfo) {
  let upperdir;
  for (const line of mountinfo.split("\n")) {
    const separator = line.indexOf(" - ");
    if (separator < 0 || line.slice(0, separator).split(" ")[4] !== "/") continue;
    const [fstype, , options = ""] = line.slice(separator + 3).split(" ");
    const match = fstype === "overlay" ? /(?:^|,)upperdir=([^,]+)/.exec(options) : null;
    upperdir = match && /\/[0-9a-f]{64}\//.test(match[1]) ? match[1] : undefined;
  }
  return upperdir;
}

/** Where this process runs. Digests only, in the format every other owner record uses. */
export function selectorOwnerScope() {
  if (process.platform !== "linux") return { host: digest(process.platform, hostname()) };
  const boot = optional(() => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim());
  const network = optional(() => readlinkSync("/proc/self/ns/net"));
  const pidNamespace = optional(() => readlinkSync("/proc/self/ns/pid"));
  const container = optional(() => rootOverlayUpperdir(readFileSync("/proc/self/mountinfo", "utf8")));
  const scope = { host: digest("linux", hostname()) };
  if (boot && /^[0-9a-f-]{36}$/.test(boot) && network && /^net:\[\d+\]$/.test(network)) {
    scope.boot = digest("boot", boot);
    scope.network = digest("net", network);
  }
  if (container) scope.container = digest("container", container);
  // No reader can recognize a scope without a PID namespace, so it must not claim to be one.
  if ((!scope.network && !scope.container) || !pidNamespace || !/^pid:\[\d+\]$/.test(pidNamespace)) return { unprovable: true };
  scope.pidNamespace = digest("pid", pidNamespace);
  return scope;
}

function samePidSpace(recorded, own) {
  if (!recorded || typeof recorded !== "object" || Array.isArray(recorded)) return false;
  if (typeof recorded.host !== "string" || recorded.host !== own.host) return false;
  if (own.pidNamespace === undefined) return ["boot", "network", "container", "pidNamespace"].every(key => recorded[key] === undefined);
  if (recorded.pidNamespace !== own.pidNamespace) return false;
  return own.pidNamespace === digest("pid", "pid:[4026531836]") || (own.boot !== undefined && recorded.boot === own.boot);
}

function linuxStart(pid) {
  const stat = optional(() => readFileSync("/proc/" + pid + "/stat", "utf8"));
  const end = stat?.startsWith(pid + " (") ? stat.lastIndexOf(") ") : -1;
  const ticks = end < 0 ? undefined : stat.slice(end + 2).trim().split(/\s+/)[19];
  const boot = optional(() => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim());
  const value = "linux:" + boot + ":" + ticks;
  return LINUX_START.test(value) ? value : undefined;
}

/** kern.proc.pid through Bun's builtin FFI, as src/server/recorded-pid-identity.ts reads it. */
function darwinStart(pid) {
  if (!process.versions.bun) return undefined;
  const { dlopen, ptr } = createRequire(import.meta.url)("bun:ffi");
  const lib = dlopen("/usr/lib/libSystem.B.dylib", {
    sysctl: { args: ["ptr", "u32", "ptr", "ptr", "ptr", "u64"], returns: "i32" },
  });
  try {
    const mib = new Int32Array([1, 14, 1, pid]);
    const info = Buffer.alloc(1024);
    const size = new BigUint64Array([BigInt(info.length)]);
    if (lib.symbols.sysctl(ptr(mib), mib.length, ptr(info), ptr(size), null, 0n) !== 0 || size[0] !== 648n) return undefined;
    if (info.readInt32LE(40) !== pid) return undefined;
    const value = "darwin:" + info.readBigInt64LE(0) + ":" + info.readInt32LE(8);
    return DARWIN_START.test(value) ? value : undefined;
  } finally { lib.close(); }
}

/** Creation time in .NET ticks, cut to the microseconds other owners record. */
function windowsStart(pid) {
  const root = process.env.SystemRoot;
  if (!root || !isAbsolute(root)) return undefined;
  const result = spawnSync(join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", "(Get-Process -Id " + pid + " -ErrorAction Stop).StartTime.ToUniversalTime().Ticks"],
    { encoding: "utf8", timeout: 5_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  const ticks = result.status === 0 ? /^\s*([1-9]\d{17,18})\s*$/.exec(result.stdout ?? "")?.[1] : undefined;
  return ticks ? "win32:" + (BigInt(ticks) - BigInt(ticks) % 10n) : undefined;
}

/** The exact creation identity of a process, or undefined. Never a rounded value. */
function exactStart(pid) {
  if (process.platform === "linux") return linuxStart(pid);
  if (process.platform === "darwin") return darwinStart(pid);
  return process.platform === "win32" ? windowsStart(pid) : undefined;
}

/** True only when the process that has this PID now is proven to be another one than the recorded one. */
function startDiffers(pid, recorded, readStart) {
  if (typeof recorded !== "string") return false;
  if (process.platform === "linux") {
    const boot = optional(() => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim());
    const recordedBoot = LINUX_START.exec(recorded)?.[1];
    if (!recordedBoot || !boot) return false;
    if (recordedBoot !== boot) return true;
  }
  const current = readStart(pid);
  if (process.platform === "linux") return current !== undefined && current !== recorded;
  if (process.platform === "darwin") {
    const seconds = DARWIN_START.exec(recorded)?.[1];
    if (!seconds) return false;
    if (current) return current !== recorded;
    const listed = spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8", timeout: 2_000, env: { LC_ALL: "C", TZ: "UTC0" }, stdio: ["ignore", "pipe", "ignore"],
    });
    const started = listed.status === 0 ? Date.parse(listed.stdout.trim() + " UTC") : NaN;
    return Number.isFinite(started) && Math.abs(started / 1000 - Number(seconds)) > 1;
  }
  const ticks = WIN32_START.exec(recorded)?.[1];
  const now = WIN32_START.exec(current ?? "")?.[1];
  if (!ticks || !now) return false;
  const distance = BigInt(ticks) - BigInt(now);
  return distance > 10_000n || distance < -10_000n;
}

/** This process keeps its start. */
function ownStart(ctx) { return ctx.ownStart ??= ctx.io.startIdentity(process.pid); }

/** "gone" only on positive evidence. EPERM, an unreadable record and a foreign PID space all keep the hold. */
function holderState(ctx, record) {
  const pid = record?.pid;
  // One that is gone never comes back, and on Windows every look costs a PowerShell. Without an exact start identity the
  // next process with this PID could have written the same record, and in another container the same pair is another process.
  const exact = [LINUX_START, DARWIN_START, WIN32_START].some(format => typeof record?.startId === "string" && format.test(record.startId)) ? JSON.stringify([pid, record.startId, record.ownerScope ?? null]) : undefined;
  if (exact && ctx.gone.has(exact)) return "gone";
  const state = judgeHolder(ctx, record);
  if (exact && state === "gone") ctx.gone.add(exact);
  return state;
}

function judgeHolder(ctx, record) {
  const pid = record?.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return "unknown";
  const scoped = record.ownerScope !== undefined && record.ownerScope !== null;
  const here = !scoped || samePidSpace(record.ownerScope, ctx.ownScope());
  try { ctx.io.kill(pid, 0); } catch (error) {
    if (error?.code === "ESRCH") return here ? "gone" : "unknown";
    if (error?.code !== "EPERM") return "unknown";
  }
  return here && startDiffers(pid, record.startId, ctx.io.startIdentity) ? "gone" : "alive";
}

// ── Records ──

const updateFolder = ctx => join(ctx.home, "update");
const journalFile = ctx => join(updateFolder(ctx), "journal.json");
const lockFile = ctx => join(updateFolder(ctx), "journal.lock");

function validInstall(value) {
  return Boolean(value) && typeof value === "object" && typeof value.root === "string" && isAbsolute(value.root) && resolve(value.root) === value.root
    && dirname(value.root) !== value.root && typeof value.version === "string" && value.version.length > 0
    && typeof value.identity === "string" && value.identity.length > 0;
}

const validStart = row => Boolean(row) && typeof row.id === "string" && row.id !== "" && (Number.isFinite(row.at) || typeof row.at === "string")
  && (row.slot === undefined || row.slot === "unknown" || START_SLOTS.has(row.slot));

/** What activation-journal.mjs accepts. A record that it calls malformed is not made worse here. */
function validJournal(ctx, value) {
  const early = (EARLY_PHASES.has(value.phase) || value.phase === "cancelled" || value.phase === "recovery_required") && value.to?.identity === undefined;
  return value.schema === 1 && value.kind === "update" && typeof value.attempt === "string" && UUID.test(value.attempt)
    && Number.isSafeInteger(value.revision) && value.revision >= 0 && KNOWN_PHASES.has(value.phase)
    && validInstall(early ? { version: "unknown", ...value.to, identity: "unknown" } : value.to) && validInstall(value.from)
    && (value.snapshot === undefined ? value.snapshotPolicy !== "required"
      : value.snapshotPolicy === "required" && value.snapshot === join(ctx.home, "backups", "update-" + value.attempt))
    && (value.snapshotPolicy === undefined || value.snapshotPolicy === "required" || value.snapshotPolicy === "not-required")
    && (value.startAttempts === undefined || (Array.isArray(value.startAttempts) && value.startAttempts.every(validStart)))
    && (value.previousTrees === undefined || (Array.isArray(value.previousTrees) && value.previousTrees.every(validInstall)))
    && (value.rollbackPrepared === undefined || (Number.isSafeInteger(value.rollbackPrepared) && value.rollbackPrepared >= 0));
}

/** The journal, or null when there is none or this version may not act on it. */
function readJournal(ctx) {
  const value = readObject(journalFile(ctx), JOURNAL_MAX_BYTES);
  return value && validJournal(ctx, value) ? value : null;
}

function syncFolder(ctx, path) {
  if (process.platform === "win32") return;
  const fd = openSync(path, "r");
  try { ctx.io.fsync(fd); } finally { closeSync(fd); }
}

/** No change may start after the supervisor could already have given up on this process. */
function assertTime(ctx) {
  if (performance.now() >= ctx.deadline) throw failure("the selector ran out of time", "ESELECTORTIME");
}

function writeNew(ctx, path, value) {
  const fd = openSync(path, "wx", 0o600);
  try { ctx.io.write(fd, JSON.stringify(value) + "\n"); ctx.io.fsync(fd); } finally { closeSync(fd); }
}

/** Compare attempt and revision, then replace the journal durably. The caller holds the lock. */
function transition(ctx, lock, journal, patch) {
  lock.assertHeld();
  const current = readJournal(ctx);
  if (!current || current.attempt !== journal.attempt || current.revision !== journal.revision) throw failure("the update journal changed", "ESELECTORCAS");
  assertTime(ctx);
  const next = { ...current, ...patch, revision: current.revision + 1 };
  const temporary = journalFile(ctx) + "." + randomUUID() + ".tmp";
  try {
    writeNew(ctx, temporary, next);
    retryBusy(ctx, () => renameSync(temporary, journalFile(ctx)));
  } catch (error) {
    optional(() => unlinkSync(temporary));
    throw error;
  }
  syncFolder(ctx, updateFolder(ctx));
  const written = readJournal(ctx);
  if (written?.revision !== next.revision || written.attempt !== next.attempt) throw failure("the update journal could not be read back", "ESELECTORCAS");
  return written;
}

/** Antivirus and indexers hold files on Windows for a moment. */
function retryBusy(ctx, operation) {
  for (let attempt = 0; ; attempt += 1) {
    try { return operation(); } catch (error) {
      if (process.platform !== "win32" || attempt >= 8 || !["EPERM", "EBUSY", "EACCES"].includes(error?.code)) throw error;
      assertTime(ctx);
      pause(50 * (attempt + 1));
    }
  }
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));
function pause(ms) { Atomics.wait(sleeper, 0, 0, ms); }

// ── Lock ──

// The record formats of activation-journal.mjs. It keeps whatever else it finds, and so does this file.
const SCOPE_KEYS = new Set(["host", "boot", "network", "container", "pidNamespace"]);
const RECORDED_START = {
  linux: /^linux:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:(?:0|[1-9]\d{0,19})$/, darwin: /^darwin:[1-9]\d{0,19}:(?:0|[1-9]\d{0,5})$/, win32: /^win32:[1-9]\d{0,18}$/,
};

function validScope(scope) {
  if (!scope || typeof scope !== "object" || Array.isArray(scope)) return false;
  if (scope.unprovable === true) return Object.keys(scope).length === 1;
  return typeof scope.host === "string" && scope.host.length > 0 && Object.entries(scope).every(([key, value]) => SCOPE_KEYS.has(key) && typeof value === "string" && value.length > 0);
}

/**
 * What a lock and a takeover claim have in common. Node cannot read its own start identity on macOS and Windows and
 * writes null there. An unused PID can still release such a record.
 */
function validHolder(ctx, record) {
  return Boolean(record) && Number.isSafeInteger(record.pid) && record.pid > 0 && record.pid <= 0x7fffffff && validScope(record.ownerScope)
    && ((record.startId === null && (ctx.platform === "darwin" || ctx.platform === "win32")) || (typeof record.startId === "string" && record.startId.length <= 128 && RECORDED_START[process.platform]?.test(record.startId) === true))
    && typeof record.token === "string" && UUID.test(record.token) && Number.isFinite(record.acquiredAt);
}

function validLock(ctx, record) {
  return validHolder(ctx, record) && record.schema === 1 && (record.kind === "update" || record.kind === "engine") && record.home === ctx.home
    && Number.isFinite(record.expiresAt);
}

/** Named after the token it is for, with nothing else inside. One that was not published yet has its own token there too. */
function validClaim(ctx, claim, key, path) {
  const [target, unpublished, ...more] = key.split(".tmp.");
  return validHolder(ctx, claim) && UUID.test(target) && more.length === 0 && (unpublished === undefined || unpublished === claim.token)
    && readdirSync(path).length === 1;
}

function removeClaim(ctx, path) {
  optional(() => unlinkSync(join(path, "claim.json")));
  optional(() => rmdirSync(path));
  optional(() => syncFolder(ctx, updateFolder(ctx)));
}

/**
 * A kill before a claim is published leaves its temporary folder without a claim.json, or with half of one. It never had
 * a say, so it is kept and ignored, as in activation-journal.mjs. One that can be read and is wrong still counts.
 */
function readableClaim(path) {
  return optional(() => { JSON.parse(readBounded(join(path, "claim.json"), LOCK_MAX_BYTES).toString("utf8")); return true; }) === true;
}

const claimPrefix = ctx => lockFile(ctx) + ".takeover.";

/**
 * Claims of dead processes, as a map from the token a claim is for to its own token. Null while any other process is
 * or may be at work here. Removes nothing but empty folders, whose creator died before it wrote who it is.
 */
function deadClaims(ctx, own) {
  const dead = new Map();
  const prefix = basename(claimPrefix(ctx));
  ctx.wrongClaim = undefined;
  for (const name of readdirSync(updateFolder(ctx)).filter(entry => entry.startsWith(prefix))) {
    const path = join(updateFolder(ctx), name);
    const stat = path === own ? null : lstatOrNull(path);
    if (!stat) continue;
    if (!stat.isDirectory()) { ctx.wrongClaim = path; return null; }
    if (name.includes(".tmp.") && !readableClaim(path)) continue;
    const claim = readObject(join(path, "claim.json"), LOCK_MAX_BYTES);
    if (claim === null) {
      if (ctx.io.now() - stat.mtimeMs < EMPTY_CLAIM_MS || !optional(() => { rmdirSync(path); return true; })) return null;
      continue;
    }
    if (!validClaim(ctx, claim, name.slice(prefix.length), path)) { ctx.wrongClaim = path; return null; }
    if (holderState(ctx, claim) !== "gone") return null;
    dead.set(name.slice(prefix.length), claim.token);
  }
  return dead;
}

/** The dead claims for this lock, each for the one before, and the token that the next claim has to be for. */
function claimChain(dead, lockToken) {
  const links = [];
  let next = lockToken;
  while (dead.has(next) && !links.includes(next)) { links.push(next); next = dead.get(next); }
  return { links, next };
}

function publishLock(ctx) {
  const path = lockFile(ctx);
  const token = randomUUID();
  const now = ctx.io.now();
  const startId = ctx.platform === "linux" ? ownStart(ctx) : null;
  // On Linux nobody accepts a lock without one, so after a kill it would stay for ever.
  if (startId === undefined) throw failure("this process has no exact start identity to take the lock with", "ESELECTORIDENTITY");
  const record = {
    schema: 1, kind: "update", home: ctx.home, pid: process.pid, startId,
    ownerScope: ctx.ownScope(), token, acquiredAt: now, expiresAt: now + LOCK_LEASE_MS,
  };
  const temporary = path + "." + token + ".tmp";
  try {
    writeNew(ctx, temporary, record);
    linkSync(temporary, path);
  } catch (error) {
    if (error?.code === "EEXIST") return null;
    throw error;
  } finally { optional(() => unlinkSync(temporary)); }
  const held = () => readObject(path, LOCK_MAX_BYTES)?.token === token;
  const lock = {
    assertHeld() { if (!held()) throw failure("the activation lock is no longer held", "ESELECTORLOCK"); },
    release() { optional(() => { if (held()) { unlinkSync(path); syncFolder(ctx, updateFolder(ctx)); } }); },
  };
  try { syncFolder(ctx, updateFolder(ctx)); } catch (error) { lock.release(); throw error; }
  return lock;
}

/**
 * Remove the lock of a dead process. A path that is free again can belong to a new claim at any moment, so a dead claim
 * for this lock stays until the lock is gone, when no claim for it can matter any more. The own claim is for the last
 * dead one instead, under a name nobody had before. After it is published, any other live claim means to step back.
 * Returns true when the lock is gone.
 */
function removeDeadLock(ctx, dead, chain) {
  const startId = ownStart(ctx);
  // Other owners reject a claim without an exact identity and could then never clean it up.
  if (!startId) throw failure("this process has no exact start identity to claim the lock with", "ESELECTORIDENTITY");
  const claim = claimPrefix(ctx) + chain.next;
  // Prepared under a name nobody scans, so that a kill in between leaves no claim without an owner.
  const temporary = lockFile(ctx) + ".claim." + randomUUID();
  let claimed = false;
  try {
    assertTime(ctx);
    mkdirSync(temporary, { mode: 0o700 });
    writeNew(ctx, join(temporary, "claim.json"), { pid: process.pid, startId, ownerScope: ctx.ownScope(), token: randomUUID(), acquiredAt: ctx.io.now() });
    syncFolder(ctx, temporary);
    renameSync(temporary, claim);
    claimed = true;
    syncFolder(ctx, updateFolder(ctx));
    // activation-journal.mjs removes a dead claim and puts its own in that place without a second look at the others.
    if (chain.links.length > 0) ctx.io.pause(CLAIM_SETTLE_MS);
    assertTime(ctx);
    const others = deadClaims(ctx, claim);
    if (!others || claimChain(others, dead.token).links.join() !== chain.links.join()) return;
    const current = readObject(lockFile(ctx), LOCK_MAX_BYTES);
    if (current?.token !== dead.token || holderState(ctx, current) !== "gone") return;
    unlinkSync(lockFile(ctx));
    syncFolder(ctx, updateFolder(ctx));
    for (const key of chain.links) removeClaim(ctx, claimPrefix(ctx) + key);
    return true;
  } catch (error) {
    if (!["EEXIST", "ENOTEMPTY", "EPERM"].includes(error?.code)) throw error;
  } finally { removeClaim(ctx, claimed ? claim : temporary); }
}

/** The lock, or null while another process holds it or may hold it. */
function acquireLock(ctx) {
  const until = Math.min(performance.now() + LOCK_WAIT_MS, ctx.deadline);
  for (;;) {
    const claims = deadClaims(ctx);
    const existing = claims ? readObject(lockFile(ctx), LOCK_MAX_BYTES) : undefined;
    if (claims && (existing === null || validLock(ctx, existing))) {
      const chain = claimChain(claims, existing?.token);
      // Claims for locks that are gone. No lock ever gets the same token again.
      for (const key of claims.keys()) if (!chain.links.includes(key)) removeClaim(ctx, claimPrefix(ctx) + key);
      if (existing === null) {
        const lock = publishLock(ctx);
        if (lock) return lock;
      } else if (holderState(ctx, existing) === "gone") {
        // To identify itself takes a PowerShell on Windows. Once the lock is gone, that time was not spent waiting.
        if (removeDeadLock(ctx, existing, chain) || performance.now() < until) continue;
      }
    }
    if (performance.now() >= until) return null;
    pause(50);
  }
}

// ── Folders ──

/**
 * Whether the folder is the recorded one. This is observedInstallIdentity of lkg.mjs: device, inode and the later time of
 * the folder and its manifest, as exact integers. The device number is given out when a file system is mounted, so it may
 * be another one after the very reboot that interrupted the update. It is not compared.
 */
function isRecorded(root, recorded) {
  const known = /^\d+:(\d+:\d+)$/.exec(recorded ?? "")?.[1];
  if (!known) return false;
  const stat = statSync(root, { bigint: true });
  const manifest = lstatSync(join(root, "package.json"), { bigint: true, throwIfNoEntry: false })?.mtimeNs ?? 0n;
  return known === stat.ino + ":" + (stat.mtimeNs > manifest ? stat.mtimeNs : manifest);
}

function readManifest(root) {
  try { return readObject(join(root, "package.json"), 4 * 1024 * 1024) ?? undefined; }
  catch (error) { if (error?.code === "ESELECTORLINK") return undefined; throw error; }
}

function fileSize(path) {
  try { const stat = statSync(path); return stat.isFile() ? stat.size : 0; }
  catch (error) { if (missing(error) || error?.code === "ELOOP") return 0; throw error; }
}

function largestFile(root, depth = 3) {
  let largest = 0;
  for (const entry of readdirSync(root)) {
    const path = join(root, entry);
    let stat;
    try { stat = statSync(path); } catch (error) { if (missing(error) || error?.code === "ELOOP") continue; throw error; }
    if (stat.isFile()) largest = Math.max(largest, stat.size);
    else if (stat.isDirectory() && depth > 0) largest = Math.max(largest, largestFile(path, depth - 1));
  }
  return largest;
}

// From launcher-modules.mjs, which a copied file cannot import: comments, strings, templates and regular expressions.
const TOKENS = /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'|`(?:\\[\s\S]|[^`\\])*`|(?<=(?:^|[(,=:[!&|?{};+*%~^<>\n-]|\breturn|=>)[ \t]*)\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])*\/[a-z]*/g;
const STATIC_IMPORT = /(?:^|(?<=[;}]))[ \t]*(?:(?:import|export)\s[^"';]*?\bfrom\s*|import\s*)["'](\.{1,2}\/[^"'\n]+)["']/gm;

function bare(source) {
  let code = "", end = 0;
  for (const { 0: token, index } of source.matchAll(TOKENS)) {
    code += source.slice(end, index);
    const name = /^["']/.test(token) && /\b(?:from|import)\s*$/.test(code.slice(-1_000));
    code += name ? token : /^["']/.test(token) ? token[0] + token[0] : token.replace(/[^\n]/g, " ");
    end = index + token.length;
  }
  return code + source.slice(end);
}

/** The files Node has to load before the launcher can run, as far as they are missing or empty. */
function missingLauncherFiles(root) {
  const files = new Set([join(root, "bin", "ocx.mjs")]), missingFiles = [];
  for (const file of files) {
    const source = optional(() => readFileSync(file, "utf8")) ?? "";
    if (!source.trim()) { missingFiles.push(relative(root, file)); continue; }
    if (/\.m?js$/.test(file)) for (const [, path] of bare(source).matchAll(STATIC_IMPORT)) files.add(resolve(dirname(file), path));
  }
  return missingFiles;
}

/** The checks of verifyInstallTree (transactional-install.mjs), plus the entry that macOS and Windows services run. */
export function installTreeFailures(root, version) {
  const manifest = readManifest(root);
  if (!manifest) return ["package.json unreadable"];
  const failures = [];
  if (manifest.version !== version) failures.push("version is " + manifest.version + ", expected " + version);
  if (fileSize(join(root, "bin", "ocx.mjs")) < 1024) failures.push("bin/ocx.mjs missing or truncated");
  else if (missingLauncherFiles(root).length > 0) failures.push("launcher files missing or empty: " + missingLauncherFiles(root).slice(0, 3).join(", "));
  if (fileSize(join(root, "src", "cli", "index.ts")) === 0) failures.push("src/cli/index.ts missing or empty");
  const bun = join(root, "node_modules", "bun");
  if (lstatOrNull(bun) && largestFile(bun) < COMPLETE_BUN_BYTES) failures.push("bundled Bun missing or truncated");
  const dependencies = Object.keys(manifest.dependencies ?? {});
  const loadBearing = dependencies.filter(name => name === "bun" || name === "zod");
  for (const name of loadBearing.length > 0 ? loadBearing : dependencies.slice(0, 2)) {
    if (fileSize(join(root, "node_modules", ...name.split("/"), "package.json")) === 0) failures.push("dependency missing: " + name);
  }
  return failures;
}

/** What is in the live slot, seen from this journal. */
function classifyLive(journal) {
  const live = journal.to.root;
  assertPlainFolder(dirname(live));
  if (!lstatOrNull(live)) return { kind: "vacant" };
  assertPlainFolder(live);
  const version = readManifest(live)?.version;
  // A folder without a readable manifest may be an npm install that is still running.
  if (typeof version !== "string") return { kind: "unreadable" };
  if (version === journal.to.version && isRecorded(live, journal.to.identity)) return { kind: "new", complete: installTreeFailures(live, version).length === 0 };
  if (version === journal.from.version && isRecorded(live, journal.from.identity)) return { kind: "old" };
  return { kind: "external", version };
}

/** The preserved previous version: good, or the proven reason why it cannot be used. */
function inspectPrevious(journal) {
  const { root, version, identity } = journal.from;
  const scope = dirname(journal.to.root);
  if (dirname(root) !== scope || !basename(root).startsWith(LKG_PREFIX)) {
    throw failure("the recorded previous version is not beside the installation: " + root, "ESELECTORPATH");
  }
  if (!lstatOrNull(root)) return { good: false, absent: true, reason: "the previous version is gone: " + root };
  assertPlainFolder(root);
  if (!isRecorded(root, identity)) return { good: false, reason: "the previous version is not the recorded folder: " + root };
  const failures = installTreeFailures(root, version);
  return failures.length > 0 ? { good: false, reason: "the previous version is incomplete (" + failures.join(", ") + "): " + root } : { good: true };
}

/** The Windows wrapper puts the folder named there back when the slot is empty. With a version in the slot it is obsolete. */
function clearRestoreMark(journal) { optional(() => unlinkSync(join(dirname(journal.to.root), RESTORE_MARK))); }

/**
 * What the fence of a snapshot says, by the rule of npm-state-snapshot.mjs: the state of a snapshot without a running
 * restore, or "open" when a restore is unfinished or that cannot be ruled out. U-06 writes the id of the folder into every
 * record. Without fence and manifest the attempt was given up before its first copy.
 */
function fenceState(folder) {
  const path = join(folder, "update-snapshot-fence.json");
  const fence = optional(() => readObject(path, JOURNAL_MAX_BYTES));
  if (fence === null) return absent(path) && absent(join(folder, "update-snapshot-manifest.json")) ? "none" : "open";
  const settled = fence?.schema === 1 && "update-" + fence.attemptId === basename(folder) && ["creating", "incomplete", "complete"].includes(fence.state);
  return settled ? fence.state : "open";
}

/**
 * How far the state restore of this update got, from the U-06 records. Read-only.
 * "interrupted": some stores may be back and others not, so nothing may start on this home. ctx.interrupted keeps
 * every such snapshot, see restoreSettled.
 */
function restoreState(ctx, journal) {
  return journal.snapshot === undefined ? "none" : snapshotState(ctx, journal.snapshot);
}

/**
 * The state restore of any update in this home that is unfinished or cannot be ruled out, by the rule of
 * npm-state-snapshot.mjs. It belongs to the home, whichever record it came from, so no version is put back over it.
 */
function unfinishedRestore(ctx) {
  const backups = join(ctx.home, "backups");
  let names;
  try { names = readdirSync(backups); }
  catch (error) {
    // Nothing is moved in there, so a link to another disk is fine. One that leads nowhere proves nothing.
    return error?.code === "ENOTDIR" || (error?.code === "ENOENT" && absent(backups)) ? undefined : backups;
  }
  return names.filter(name => name.startsWith("update-")).map(name => join(backups, name)).find(folder => (optional(() => fenceState(folder)) ?? "open") === "open");
}

function snapshotState(ctx, folder) {
  const state = optional(() => {
    if (!lstatOrNull(folder)) return "none";
    assertPlainFolder(folder);
    return fenceState(folder);
  }) ?? "open";
  if (state === "open") {
    if (!ctx.interrupted.has(folder)) {
      ctx.interrupted.add(folder);
      optional(() => ctx.onHold?.());
    }
    return "interrupted";
  }
  if (state !== "complete") return "none";
  const receipt = optional(() => readObject(join(folder, "update-snapshot-receipt.json"), JOURNAL_MAX_BYTES));
  return receipt?.schema === 1 && receipt.state === "complete" && "update-" + receipt.attemptId === basename(folder) ? "restored" : "not-started";
}

/**
 * True when no restore that this run saw unfinished is still open. Only its own "restored" record ends one. A record
 * that is missing or unreadable by now does not, and neither does a journal that was closed or replaced meanwhile.
 */
function restoreSettled(ctx) {
  return [...ctx.interrupted].every(folder => optional(() => snapshotState(ctx, folder)) === "restored");
}

/**
 * Rename a folder into a free name and make both folder entries durable before anything else happens.
 * Both parents are synced before the move as well, so that a full or failing disk shows up while nothing has moved.
 */
function moveFolder(ctx, lock, from, to) {
  lock.assertHeld();
  assertPlainFolder(from);
  assertPlainFolder(dirname(to));
  const syncParents = () => { for (const parent of new Set([dirname(from), dirname(to)])) syncFolder(ctx, parent); };
  syncParents();
  if (lstatOrNull(to)) throw failure("the destination is occupied: " + to, "ESELECTORCOLLISION");
  retryBusy(ctx, () => { assertTime(ctx); ctx.io.rename(from, to); });
  syncParents();
}

// ── Runtime ──

const LOOPBACK = ["127.0.0.1", "::1"];
const EVERY_ADDRESS = "every address";
const probeLimit = ctx => Math.min(PORT_PROBE_MS, ctx.deadline - performance.now());

/** Every address this machine has now. A link-local one is only valid together with its interface. */
function localAddresses() {
  const interfaces = networkInterfaces();
  return Object.entries(interfaces).flatMap(([name, entries]) => entries.map(entry =>
    entry.address + (entry.scopeid && /^fe[89ab]/i.test(entry.address) ? "%" + (process.platform === "win32" ? entry.scopeid : name) : "")));
}

// Every column to the end of the row, with a state that exists. X stands for a hexadecimal digit. The pointer is hidden at
// times. Timers and window are missing for a half-open connection (03) and for one kept only until it ends (05, 06).
const LINUX_TCP_ENDS = "^\\s*\\d+: (?:X{8}:X{4} X{8}|X{32}:X{4} X{32}):X{4} ";
const LINUX_TCP_COLUMNS = " X{8,}:X{8,} X{2}:X{8,} X{8,} +\\d+ +\\d+ +\\d+ +\\d+ +(?:[0-9a-f]+|\\(?_*ptrval_*\\)?)";
const LINUX_TCP_ROW = new RegExp((LINUX_TCP_ENDS + "(?:0[356]" + LINUX_TCP_COLUMNS + "|0[1-9A-D]" + LINUX_TCP_COLUMNS + "(?: +\\d+){4} +-?\\d+)\\s*$").replaceAll("X", "[0-9A-F]"));
// Protocol, two ends and a state of one or two words.
const WINDOWS_TCP_ROW = /^\s*TCP\s+(\S+)\s+(\S+)\s{2,}\S+(?: \S+)?\s*$/;

/** The address and port of one end of a connection as netstat writes it, or null. */
function windowsEnd(text) {
  const [, ipv6, ipv4, port] = text.match(/^(?:\[([^\]]+)\]|([^:]+)):(\d{1,5})$/) ?? [];
  const address = ipv6 ?? ipv4 ?? "";
  return isIP(address) === (ipv6 ? 6 : 4) && Number(port) <= 65_535 ? { address, port: Number(port) } : null;
}

/**
 * Ports with a TCP listener on any address. Null when the text is not such a list, or when a single row of it cannot be
 * read, because that row could be the listener in question. The heading and the states of netstat are translated.
 */
export function listeningPorts(text, platform) {
  const lines = text.split(/\r?\n/).filter(line => line.trim() !== "");
  const linux = platform === "linux";
  const start = linux ? 1 : lines.findIndex(line => /^\s*(?:TCP|UDP)\s/.test(line));
  if (start < 1 || (linux && !lines[0]?.includes("local_address"))) return null;
  const ports = new Set();
  for (const line of lines.slice(start)) {
    if (!linux && /^\s*UDP\s/.test(line)) continue;
    if (linux) {
      if (!LINUX_TCP_ROW.test(line)) return null;
      const [, local, , state] = line.trim().split(/\s+/);
      if (state === "0A") ports.add(parseInt(local.split(":")[1], 16));
      continue;
    }
    const row = line.match(WINDOWS_TCP_ROW);
    const local = row && windowsEnd(row[1]), remote = row && windowsEnd(row[2]);
    if (!local || !remote) return null;
    if (remote.port === 0) ports.add(local.port);
  }
  // Every Windows listens somewhere.
  return linux || ports.size > 0 ? ports : null;
}

/**
 * Whether anything listens on this port on any address. No list of interfaces can answer that on Linux and Windows, which
 * also serve all of 127.0.0.0/8. To bind the wildcard can raise a firewall prompt there, so the system is asked.
 */
function listensAnywhere(port) {
  let texts;
  if (process.platform === "linux") {
    const ipv6 = "/proc/net/tcp6";
    texts = [readFileSync("/proc/net/tcp", "utf8"), ...(lstatOrNull(ipv6) ? [readFileSync(ipv6, "utf8")] : [])];
  } else {
    const root = process.env.SystemRoot;
    if (!root || !isAbsolute(root)) throw failure("the Windows folder is unknown", "ESELECTORADDRESS");
    const listed = spawnSync(join(root, "System32", "netstat.exe"), ["-a", "-n"], { encoding: "utf8", timeout: 5_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
    texts = [listed.status === 0 ? listed.stdout : ""];
  }
  const lists = texts.map(text => listeningPorts(text, process.platform));
  if (lists.includes(null)) throw failure("the listening ports of this machine cannot be read", "ESELECTORADDRESS");
  return lists.some(ports => ports.has(port));
}

/**
 * True only when nothing listens there. Where a dial is neither answered nor refused, a port that can be bound is free,
 * as in proxy-liveness-probe.mjs. A machine without IPv6 has no ::1 that anything could listen on. Error codes do not tell,
 * because a low port is refused for want of permission first.
 */
function portClosed(ctx, host, port) {
  if (host === EVERY_ADDRESS) return Promise.resolve(!listensAnywhere(port));
  const limit = probeLimit(ctx);
  if (limit <= 0) return Promise.resolve(false);
  return new Promise(finish => {
    let dialed = false;
    const bind = () => {
      if (dialed) return;
      dialed = true;
      clearTimeout(timer);
      socket.destroy();
      // Whatever fails in here proves nothing.
      optional(() => {
        const server = createServer(other => other.destroy());
        server.once("error", () => finish(LOOPBACK.includes(host) && optional(() => !localAddresses().includes(host)) === true));
        server.listen({ host, port, exclusive: true }, () => server.close(() => finish(true)));
        return true;
      }) ?? finish(false);
    };
    const end = closed => { if (!dialed) { dialed = true; clearTimeout(timer); socket.destroy(); finish(closed); } };
    const timer = setTimeout(bind, limit);
    const socket = connect({ host, port });
    socket.once("connect", () => end(false));
    socket.on("error", error => { if (error?.code === "ECONNREFUSED") end(true); else bind(); });
  });
}

const validPort = port => Number.isInteger(port) && port > 0 && port <= 65_535;

/**
 * Every address to dial for one that a proxy was told to listen on. A name stands for all it resolves to. Loopback means
 * both families, as in src/server/proxy-liveness.ts, because "localhost" can be either. A wildcard means every address of
 * this machine. macOS has none that its interfaces do not list.
 */
async function dialAddresses(ctx, listening) {
  const written = (listening ?? "").trim().replace(/^\[(.*)\]$/, "$1");
  if (written === "" || written.toLowerCase() === "localhost") return LOOPBACK;
  if (written === "*") return dialAddresses(ctx, "0.0.0.0");
  let found = [written];
  if (isIP(written) === 0) {
    let timer;
    const late = new Promise((_, fail) => { timer = setTimeout(() => fail(failure("no address for " + written + " in time", "ESELECTORTIME")), Math.max(1, probeLimit(ctx))); });
    const answer = lookup(written, { all: true });
    try {
      const entries = await Promise.race([answer, late]);
      found = entries.map(entry => entry.address);
    } finally { clearTimeout(timer); }
    if (found.length === 0) throw failure("no address for " + written, "ESELECTORADDRESS");
  }
  const dial = new Set();
  for (const address of found) {
    // The URL parser writes every spelling of an IPv6 address the same way.
    const plain = isIP(address) === 6 ? new URL("http://[" + address.split("%")[0] + "]/").hostname.slice(1, -1) : address;
    let mean = [address];
    if (plain === "0.0.0.0" || plain === "::") mean = process.platform === "darwin" ? [...LOOPBACK, ...localAddresses()] : [EVERY_ADDRESS];
    else if (plain === "::1" || /^(?:127\.|::ffff:7f[0-9a-f]{2}:)/.test(plain)) mean = [address, ...LOOPBACK];
    for (const one of mean) dial.add(one);
  }
  return [...dial];
}

function readableHost(source) {
  return source.hostname === undefined || typeof source.hostname === "string";
}

/** Null when no recorded proxy process runs and its ports are closed. Otherwise what speaks against it or proves nothing. */
async function runtimeObstacle(ctx) {
  try {
    const recordFile = join(ctx.home, "runtime-port.json"), pidFile = join(ctx.home, "ocx.pid"), configFile = join(ctx.home, "config.json");
    const record = readObject(recordFile, JOURNAL_MAX_BYTES);
    if (record === undefined || (record && !(Number.isSafeInteger(record.pid) && record.pid > 0 && validPort(record.port) && readableHost(record)))) return recordFile + " cannot be read";
    const mayRun = (pid, path) => "PID " + pid + " from " + path + " may be running. If that is another program, delete " + path;
    if (record && holderState(ctx, { pid: record.pid, startId: record.startTime, ownerScope: record.ownerScope }) !== "gone") return mayRun(record.pid, recordFile);
    if (lstatOrNull(pidFile)) {
      const pid = Number(/^\s*([1-9]\d*)\s*$/.exec(readBounded(pidFile, LOCK_MAX_BYTES).toString("utf8"))?.[1]);
      if (!Number.isSafeInteger(pid)) return pidFile + " cannot be read";
      // A bare number. File times cannot tell whether another process has it now, because clocks are set. The record above
      // does not speak for it either: a later process writes this file first and may get no further.
      if (holderState(ctx, { pid }) !== "gone") return mayRun(pid, pidFile);
    }
    // People link their configuration from elsewhere. It is only read.
    const config = lstatOrNull(configFile) ? readObject(realpathSync(configFile), COMPLETE_BUN_BYTES) : {};
    if (!config || !readableHost(config)) return configFile + " cannot be read or names no address";
    // Port 0 lets the system choose one, and the record of a proxy that did so may be missing or older.
    if (config.port !== undefined && !validPort(config.port)) return "the port in " + configFile + " names no port that can be checked";
    // A service keeps the port it was installed with, whatever the configuration says since then. The address was never
    // recorded and can have changed as well, so that port counts on every address.
    const stateFile = join(ctx.home, "service-state.json");
    const service = readObject(stateFile, JOURNAL_MAX_BYTES);
    const recorded = service?.listenPort;
    if (service === undefined || (recorded !== undefined && !validPort(recorded))) return stateFile + " cannot be read";
    if (ctx.port === undefined && recorded === undefined && service?.bunPath !== undefined) return "the background service was installed by a version that did not record its port in " + stateFile;
    const pinned = [ctx.port, recorded].filter(validPort).map(port => ({ port, hostname: "0.0.0.0" }));
    const addresses = new Map();
    for (const source of [config, ...(record ? [record] : []), ...pinned]) {
      const port = source.port ?? DEFAULT_PORT;
      for (const host of await dialAddresses(ctx, source.hostname)) addresses.set(host + " port " + port, { host, port });
    }
    // All at once: a machine can have many addresses, and one that never answers takes its full time.
    const names = [...addresses.keys()];
    const closed = await Promise.all([...addresses.values()].map(({ host, port }) => portClosed(ctx, host, port)));
    return closed.includes(false) ? names[closed.indexOf(false)] + " is in use or gave no answer" : null;
  } catch (error) { return String(error?.message ?? error); }
}

// ── Start records ──

/** An uptime means something only within its boot. Without an id of the boot, the time it began has to do. */
function currentBoot() {
  return optional(() => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()) ?? "since:" + Math.round(Date.now() / 1000 - uptime());
}

function sameBoot(recorded, current) {
  if (typeof recorded !== "string") return false;
  const [left, right] = [recorded, current].map(value => Number(/^since:(\d+)$/.exec(value)?.[1] ?? NaN));
  // Two boots never begin this close together. After a larger clock change the earlier rows of this boot do not count.
  return recorded === current || Math.abs(left - right) <= 5;
}

/**
 * The unsettled starts of the last minutes. "at" is the uptime in seconds, which no clock change moves. The rows of the
 * launcher hold the time of day in milliseconds. They are kept and not counted, and neither is the length of the list.
 */
function startRows(ctx, journal) {
  const now = ctx.io.uptime(), boot = ctx.io.boot();
  return (journal.startAttempts ?? []).filter(row => row && typeof row.id === "string" && row.settled !== true && Number.isFinite(row.at) && row.at <= now && now - row.at <= START_WINDOW_SECONDS && sameBoot(row.boot, boot));
}

/** Starts of one version. Those from before a swap, or from an empty slot, say nothing about it. */
const startsOf = (rows, slot) => rows.filter(row => row.slot === slot).length;

/** The patch that records this start. Without an id that its process can settle, a start is not counted. */
function startPatch(ctx, journal, kind) {
  const slot = START_SLOTS.has(kind) ? kind : "unknown";
  const rows = [...(journal.startAttempts ?? []), ...(ctx.startId ? [{ id: ctx.startId, at: ctx.io.uptime(), boot: ctx.io.boot(), slot }] : [])];
  return {
    startFailures: startsOf(startRows(ctx, journal), slot),
    startAttempts: rows.length > START_ROWS_KEPT ? [rows[0], ...rows.slice(1 - START_ROWS_KEPT)] : rows,
    ...(slot === "new" ? { newVersionStarted: true } : {}),
  };
}

/** cmd.exe builds the id from the clock, whose separators depend on the locale. */
function normalizeStartId(value) {
  const id = typeof value === "string" ? value.replace(/[^A-Za-z0-9]+/g, "-") : "";
  return START_ID.test(id) ? id : null;
}

/**
 * For the started process. "clean": it stopped normally or stepped aside, so its own start was no failure.
 * "stable": it survived the trial period, so no earlier start counts any more. The rows stay, because an update without
 * any counts as never started. Returns whether the journal changed.
 */
export function settleStartAttempts({ home, root, outcome, startId = process.env.OCX_START_ID, io } = {}) {
  if (outcome !== "clean" && outcome !== "stable") throw new TypeError("outcome must be clean or stable");
  const ctx = createContext({ home, startId, io });
  assertPlainFolder(updateFolder(ctx));
  const relevant = journal => journal && sameRoot(journal.to.root, root) && startRows(ctx, journal).length > 0;
  if (!relevant(readJournal(ctx))) return false;
  const lock = acquireLock(ctx);
  if (!lock) return false;
  try {
    const journal = readJournal(ctx);
    if (!relevant(journal)) return false;
    const counted = startRows(ctx, journal);
    const own = counted.find(row => row.id === ctx.startId);
    if (outcome === "clean" && !own) return false;
    const settled = outcome === "clean" ? [own] : counted;
    transition(ctx, lock, journal, {
      startAttempts: journal.startAttempts.map(row => settled.includes(row) ? { ...row, settled: true } : row),
      startFailures: outcome === "clean" ? startsOf(counted, own.slot) - 1 : 0,
    });
    return true;
  } finally { lock.release(); }
}

// ── Decision ──

function createContext({ home, root, mode = "start", startId, launcher, port, actOnStartFailures = false, prepareRollback, budgetMs = SELECTOR_TIMEOUT_MS, io = {}, host, onHold }) {
  if (typeof home !== "string" || !isAbsolute(home)) throw failure("the OpenCodex home must be an absolute path", "ESELECTORPATH");
  let scope;
  return {
    // The home itself may be a link, as activationHome in activation-journal.mjs allows. Below it no link is followed.
    home: optional(() => realpathSync.native(home)) ?? resolve(home), root: root === undefined ? undefined : resolve(root), mode, launcher, port, actOnStartFailures, prepareRollback, onHold,
    interrupted: new Set(), takeovers: [], ownedByBun: nodeOnMac(host), platform: host?.platform ?? process.platform, startId: normalizeStartId(startId), deadline: performance.now() + budgetMs, ownScope: () => scope ??= selectorOwnerScope(),
    gone: new Set(),
    io: {
      rename: renameSync, write: writeFileSync, fsync: fsyncSync, now: Date.now, uptime, boot: currentBoot, pause, startIdentity: pid => optional(() => exactStart(pid)),
      kill: (pid, signal) => process.kill(pid, signal), ...io,
    },
  };
}

function sameRoot(recorded, root) {
  if (typeof root !== "string" || !isAbsolute(root)) return false;
  const fold = path => process.platform === "win32" ? path.toLowerCase() : path;
  if (fold(recorded) === fold(resolve(root))) return true;
  // Only the native call also knows the short names of Windows (RUNNER~1) and the spelling on disk. While the slot is
  // empty only its folder can be resolved, so startup-selector.ts records the long name of the slot itself.
  const real = path => optional(() => realpathSync.native(path)) ?? optional(() => join(realpathSync.native(dirname(path)), basename(path)));
  const left = real(recorded), right = real(resolve(root));
  return left !== undefined && right !== undefined && fold(left) === fold(right);
}

const proceed = (outcome, message) => ({ code: SELECTOR_EXIT.proceed, outcome, message });
const safeMode = (outcome, message) => ({ code: SELECTOR_EXIT.safeMode, outcome, message });

function manualCommands(journal) {
  return "Folders kept: " + journal.to.root + " and " + journal.from.root
    + ". To repair by hand, put a working version at the first path (npm install -g @bitkyc08/opencodex).";
}

/** A proof of a prepared rollback was seen. It counts until the journal can be read and says otherwise. */
function holdProof(ctx) {
  ctx.proofSeen = true;
  optional(() => ctx.onHold?.());
}

/** The new owner of an attempt. Evidence that the rollback was prepared stays valid, because nothing changed since. */
function takeOwnership(ctx, journal, prepared) {
  const epoch = (Number.isSafeInteger(journal.owner?.epoch) ? journal.owner.epoch : 0) + 1;
  const startId = ownStart(ctx) ?? null;
  // An owner without one looks alive for as long as anything has its PID. See bunRetryBudget.
  if (startId === null && ctx.ownedByBun) throw failure("this process has no exact start identity to own the update with", "ESELECTORIDENTITY");
  const owner = { pid: process.pid, startId, epoch, ownerScope: ctx.ownScope() };
  ctx.takeovers.push({ attempt: journal.attempt, owner });
  if (prepared) holdProof(ctx);
  return {
    owner,
    ...(prepared ? { rollbackPrepared: epoch } : {}),
  };
}

/** The proof of the present owner. One with another epoch is from an earlier owner and proves nothing. */
const hasProof = journal => journal.phase === "rolling_back" && Number.isSafeInteger(journal.owner?.epoch) && journal.rollbackPrepared === journal.owner.epoch;

/**
 * The launcher's own rollback writes no rollbackPrepared. Its record proves the same: it restores the state, or had none
 * to restore, before it writes one of these steps, and it checks a legacySnapshot there as well. The new version was moved
 * aside and is still there, or the slot was empty before.
 */
function finishedLauncherRestore(ctx, journal) {
  if (journal.phase !== "rolling_back" || !MOVE_STEPS.has(journal.step)) return false;
  const parked = join(dirname(journal.to.root), FAILED_PREFIX + journal.attempt);
  const aside = lstatOrNull(parked) !== null;
  if (aside) {
    assertPlainFolder(parked);
    if (!isRecorded(parked, journal.to.identity) || readManifest(parked)?.version !== journal.to.version) return false;
  }
  const state = restoreState(ctx, journal);
  if (state === "restored" || (journal.snapshotPolicy === "not-required" && journal.snapshot === undefined)) return aside || journal.step === "resume-restore";
  // It resumes without a restore only between the two renames of the swap, where the new version never ran.
  return journal.step === "resume-restore" && state === "not-started" && !aside;
}

/**
 * The state of this home was made to fit the previous version, and the new version could not run since: it was moved
 * aside and is still there, or the slot was already empty. If it stayed in the slot or was put back, it may have run.
 */
function isPrepared(ctx, journal) {
  return finishedLauncherRestore(ctx, journal) || hasProof(journal) && (lstatOrNull(join(dirname(journal.to.root), FAILED_PREFIX + journal.attempt)) !== null || (journal.step === "parked" && !journal.parkedDir));
}

function restoredPatch(ctx, journal) {
  const held = Array.isArray(journal.heldVersions) ? journal.heldVersions.filter(version => typeof version === "string") : [];
  const fresh = { ...journal, startAttempts: [] };
  return {
    phase: "closed", step: "restored", restoredAtUptime: ctx.io.uptime(), restoredInBoot: ctx.io.boot(), rollbacksUsed: 1,
    heldVersions: held.includes(journal.to.version) ? held : [...held, journal.to.version], ...startPatch(ctx, fresh, "old"),
  };
}

/** Time passes while the hook works, so what a move rests on is looked at again directly before it. */
function assertStillMovable(ctx, journal, slot) {
  if (classifyLive(journal).kind !== slot) throw failure("the installation changed meanwhile", "ESELECTORCHANGED");
  if (unfinishedRestore(ctx)) throw failure("a state restore began meanwhile", "ESELECTORCHANGED");
  const previous = inspectPrevious(journal);
  if (!previous.good) throw failure(previous.reason, "ESELECTORCHANGED");
}

/** Put the previous version into the empty slot. The intent is on disk before the folder moves. */
function fillSlot(ctx, lock, journal, prepared) {
  assertStillMovable(ctx, journal, "vacant");
  const interruptedSwap = journal.phase === "activating" && !prepared;
  const intent = interruptedSwap ? { step: "restore-previous" } : { phase: "rolling_back", step: "parked" };
  const owned = transition(ctx, lock, journal, { ...intent, ...takeOwnership(ctx, journal, prepared) });
  moveFolder(ctx, lock, owned.from.root, owned.to.root);
  if (classifyLive(owned).kind !== "old") throw failure("the restored folder is not the recorded previous version", "ESELECTORVERIFY");
  clearRestoreMark(owned);
  transition(ctx, lock, owned, interruptedSwap ? { phase: "cancelled", step: "cancelled", reason: "interrupted-swap" } : restoredPatch(ctx, owned));
  return proceed("restored", "The update to " + owned.to.version + " was interrupted. " + owned.from.version + " is back in place.");
}

/** Move the failed version aside, then fill the slot. Runs only while the hook holds everything still. */
function replaceNew(ctx, lock, journal) {
  assertStillMovable(ctx, journal, "new");
  const parkedDir = join(dirname(journal.to.root), FAILED_PREFIX + journal.attempt);
  let owned = transition(ctx, lock, journal, { phase: "rolling_back", step: "before-park", ...takeOwnership(ctx, journal, true) });
  try {
    moveFolder(ctx, lock, owned.to.root, parkedDir);
    owned = transition(ctx, lock, owned, { step: "parked", parkedDir });
    return fillSlot(ctx, lock, owned, true);
  } catch (error) {
    // Better the failed version than an empty slot. The next run reads the folders again.
    if (!lstatOrNull(owned.to.root)) optional(() => { lock.assertHeld(); ctx.io.rename(parkedDir, owned.to.root); syncFolder(ctx, dirname(parkedDir)); });
    throw error;
  }
}

/** One use of the injected hook. It answers for stop, listener, credentials, state and the lease until release(). */
function rollbackSession(ctx, journal) {
  let session;
  return {
    async prepare(reason) {
      if (session) return session.ok;
      session = { ok: false };
      if (typeof ctx.prepareRollback !== "function") return false;
      try {
        const answer = await ctx.prepareRollback({
          home: ctx.home, journal, reason, snapshotDir: journal.snapshot ?? null,
        });
        // Kept before anything else can fail, so that the lease of the hook is always given back.
        session.release = answer?.release;
        session.ok = answer?.ok === true && restoreState(ctx, journal) !== "interrupted" && restoreSettled(ctx);
      } catch (error) { say("the rollback could not be prepared: " + error?.message); }
      return session.ok;
    },
    async release() { try { await session?.release?.(); } catch (error) { say("the rollback lease was not released: " + error?.message); } },
  };
}

async function decide(ctx, lock, journal, session) {
  if (restoreState(ctx, journal) === "interrupted" && !await session.prepare("state-restore-interrupted")) {
    return safeMode("state-restore-unfinished", "A state restore was interrupted, or its record cannot be read. Starting now could read half-restored files. To finish it, run: ocx status");
  }
  const live = classifyLive(journal);
  if (live.kind !== "vacant") clearRestoreMark(journal);
  const rollingBack = journal.phase === "rolling_back";
  // Prepared is what somebody else said. Before a rollback moves anything, this process looks for itself.
  const stillRunning = async () => {
    const obstacle = await runtimeObstacle(ctx);
    return obstacle && safeMode("runtime-not-stopped", "Nothing was moved, because OpenCodex may still be running: " + obstacle + ". " + manualCommands(journal));
  };
  const cancel = reason => { transition(ctx, lock, journal, { phase: "cancelled", step: "cancelled", reason }); return proceed("cancelled", undefined); };
  if (live.kind === "unreadable") return proceed("unreadable-installation", "The installation folder cannot be identified. Nothing was changed.");
  if (live.kind === "external") return cancel("external-install-detected");
  if (live.kind === "old") {
    if (!rollingBack) return cancel("previous-version-in-place");
    const fits = isPrepared(ctx, journal) || restoredForPrevious(ctx, journal);
    if (!fits && !await session.prepare("rollback-unfinished")) {
      return safeMode("rollback-unproven", "The previous version is in place, but nothing proves that its state was restored.");
    }
    transition(ctx, lock, journal, restoredPatch(ctx, journal));
    return proceed("closed", "The rollback to " + journal.from.version + " is complete.");
  }
  const previous = inspectPrevious(journal);
  // The backup of an updater without a journal gets its place only after the record was written. The launcher does the rest.
  const unadopted = journal.legacyFirstUpdate === true && journal.phase === "activating" && previous.absent === true;
  if (live.kind === "vacant") {
    const unfinished = unfinishedRestore(ctx);
    if (unfinished) return safeMode("state-restore-unfinished", "A state restore is unfinished or cannot be ruled out: " + unfinished + ". Nothing was moved.");
    if (unadopted) return safeMode("rollback-unproven", "The installation folder is empty and the previous version was not registered yet. " + manualCommands(journal));
    if (!previous.good) {
      transition(ctx, lock, journal, { phase: "recovery_required", step: "no-usable-version", reason: previous.reason });
      return safeMode("no-usable-version", "No usable version is left: " + previous.reason + ". " + manualCommands(journal));
    }
    // An adopted version is the exception: the one after it was in use before the adoption.
    const started = journal.newVersionStarted === true || journal.legacyFirstUpdate === true || (journal.startAttempts ?? []).some(row => row?.slot === "new");
    if (journal.phase === "activating" && !started) return fillSlot(ctx, lock, journal, false);
    let refusal = isPrepared(ctx, journal) ? await stillRunning()
      : safeMode("rollback-unproven", "The installation folder is empty and nothing proves that the state fits " + journal.from.version + ". " + manualCommands(journal));
    if (refusal && await session.prepare("rollback-unfinished")) refusal = await stillRunning();
    return refusal ?? fillSlot(ctx, lock, journal, true);
  }
  const replace = async reason => {
    const parked = lstatOrNull(join(dirname(journal.to.root), FAILED_PREFIX + journal.attempt));
    if (!previous.good || parked || unfinishedRestore(ctx) || !await session.prepare(reason)) return null;
    return await stillRunning() ?? replaceNew(ctx, lock, journal);
  };
  if (rollingBack || !live.complete) {
    const replaced = await replace(rollingBack ? "rollback-unfinished" : "new-version-incomplete");
    if (replaced) return replaced;
    // The new version may start now, and what it writes was not prepared for. A finished restore is not done again, so
    // then no later start may go on with this rollback.
    if (restoredForPrevious(ctx, journal) && ctx.mode !== "repair") {
      transition(ctx, lock, journal, { phase: "recovery_required", step: "new-version-started", reason: "started-after-state-restore", newVersionStarted: true, rollbackPrepared: undefined });
      return proceed("rollback-ended", "The rollback of " + journal.to.version + " was not finished, and that version starts again. " + manualCommands(journal));
    }
    if (journal.rollbackPrepared !== undefined) transition(ctx, lock, journal, { rollbackPrepared: undefined });
    return proceed("rollback-deferred", "The update to " + journal.to.version + " is unfinished. Nothing was moved, because its rollback cannot be prepared here.");
  }
  if (ctx.mode === "repair") {
    if (journal.phase === "activating" && !unadopted) transition(ctx, lock, journal, { phase: "swapped", step: "swapped" });
    return proceed("new-version-in-place", journal.to.version + " is in place and complete. Start it with: ocx start");
  }
  if (ctx.actOnStartFailures && startsOf(startRows(ctx, journal), "new") >= START_FAILURE_LIMIT) {
    const replaced = await replace("start-failures");
    if (replaced) return replaced;
    if (previous.absent) return safeMode("no-usable-version", journal.to.version + " does not start and there is no previous version. " + manualCommands(journal));
  }
  transition(ctx, lock, journal, { ...(unadopted ? {} : { phase: "probation", step: "start" }), ...startPatch(ctx, journal, "new") });
  return proceed("starting-new-version", undefined);
}

/** After a rollback: the previous version failing as well is the one case that needs safe mode. */
function watchRestored(ctx, journal) {
  const since = ctx.io.uptime() - journal.restoredAtUptime;
  if (ctx.mode === "repair" || !ctx.actOnStartFailures || journal.step !== "restored" || !sameBoot(journal.restoredInBoot, ctx.io.boot()) || !(since >= 0 && since <= START_WINDOW_SECONDS)) return proceed("nothing-to-do", undefined);
  if (classifyLive(journal).kind !== "old") return proceed("nothing-to-do", undefined);
  if (startsOf(startRows(ctx, journal), "old") >= START_FAILURE_LIMIT) return safeMode("both-versions-failed", "Neither " + journal.to.version + " nor " + journal.from.version + " starts.");
  recordStart(ctx, journal, "old");
  return proceed("start-recorded", undefined);
}

/** Best effort: a start that cannot be recorded is not counted. */
function recordStart(ctx, journal, slot) {
  optional(() => {
    const lock = acquireLock(ctx);
    if (!lock) return;
    try {
      const current = readJournal(ctx);
      if (current?.attempt !== journal.attempt || current.phase !== journal.phase) return;
      if (OPEN_PHASES.has(current.phase) && restoreState(ctx, current) === "interrupted") return;
      transition(ctx, lock, current, startPatch(ctx, current, slot));
    } finally { lock.release(); }
  });
}

/** Someone else may be working on this update. Move nothing. */
function stepAside(ctx, journal, outcome, record) {
  if (ctx.mode === "repair") {
    const who = outcome === "lock-busy" ? "Another process holds " + lockFile(ctx) + " and" : "Another process (PID " + (journal.owner?.pid ?? "unknown") + ")";
    return proceed(outcome, who + " may still be working on this update. Nothing was changed.");
  }
  // While a restore is unfinished even the lock is left to its owner, who may need it to finish.
  if (record && optional(() => restoreState(ctx, journal) !== "interrupted")) recordStart(ctx, journal, optional(() => classifyLive(journal).kind) ?? "unknown");
  return proceed(outcome, undefined);
}

/** Whatever happened before, a start must not read half-restored state. Wait for a running restore as long as there is time. */
function holdForRestore(ctx, result) {
  if (ctx.mode === "repair" || result.code !== SELECTOR_EXIT.proceed || !ctx.installation) return result;
  const settled = () => {
    optional(() => {
      const journal = readJournal(ctx);
      if (journal && sameRoot(journal.to.root, ctx.installation) && OPEN_PHASES.has(journal.phase)) restoreState(ctx, journal);
    });
    return restoreSettled(ctx);
  };
  while (!settled()) {
    if (performance.now() >= ctx.deadline) {
      return { ...safeMode("state-restore-unfinished", "A state restore is unfinished. Starting now would read half-restored files. To finish it, run: ocx status"), error: result.error, installation: ctx.installation };
    }
    ctx.io.pause(Math.min(100, Math.max(1, ctx.deadline - performance.now())));
  }
  return result;
}

/**
 * An unfinished state restore of any update in this home, also one without a journal or with a finished one. The updater
 * refuses every start meanwhile (interruptedRestoreRefusal), but the version in the slot can be too old to know that.
 */
function restoreOfHome(ctx) {
  const unfinished = ctx.mode === "repair" || launcherRuns(ctx, ctx.root) ? undefined : unfinishedRestore(ctx);
  if (unfinished) optional(() => ctx.onHold?.());
  return unfinished;
}

const restoreRefusal = folder => safeMode("state-restore-unfinished", "A state restore is unfinished or cannot be ruled out: " + folder + ". Starting now could read half-restored files. To see what to do, run: ocx status");

/** Whatever the journal says, or fails to say. */
function holdForHome(ctx, result) {
  const unfinished = result.code === SELECTOR_EXIT.proceed ? restoreOfHome(ctx) : undefined;
  return unfinished ? { ...restoreRefusal(unfinished), error: result.error, installation: ctx.installation } : result;
}

/**
 * Whether the owner in the journal is this run itself, which is gone when the run ends. A rollback writes its ownership
 * twice, and either write can fail, so each one that was tried is compared.
 */
function ownedByThisRun(ctx, journal) {
  return ctx.takeovers.some(({ attempt, owner }) => journal.attempt === attempt && ["pid", "startId", "epoch"].every(key => journal.owner?.[key] === owner[key]));
}

/** During a rollback the state already fits the previous version. The launcher writes package-kept only after that, also when there was nothing to restore. */
const restoredForPrevious = (ctx, journal) => journal.phase === "rolling_back" && (journal.step === "package-kept" || restoreState(ctx, journal) === "restored");

/**
 * An update of the launcher belongs to whoever holds the lock, and its record names no owner. A rollback that this file
 * or its hook took over names one, who may have to be judged while somebody else holds the lock.
 */
function ownerState(ctx, journal) {
  if (journal.owner !== undefined) return ownedByThisRun(ctx, journal) ? "gone" : holderState(ctx, journal.owner);
  const lock = readObject(lockFile(ctx), LOCK_MAX_BYTES);
  return lock === null ? "gone" : validLock(ctx, lock) ? holderState(ctx, lock) : "unknown";
}

const proofStands = (ctx, journal) => (hasProof(journal) || restoredForPrevious(ctx, journal)) && ownerState(ctx, journal) === "gone";

/**
 * What the new version writes is not in a state that was prepared for the previous one. So it does not start while a dead
 * owner's proof of that preparation stands, for example because a full disk kept it from being cleared. The proof would
 * be believed later, when the slot is empty for another reason.
 */
function holdForProof(ctx, result) {
  if (ctx.mode === "repair" || result.code !== SELECTOR_EXIT.proceed || !ctx.installation) return result;
  const stands = optional(() => {
    const journal = readJournal(ctx);
    // A record that is missing or damaged by now denies nothing.
    if (!journal) return undefined;
    return sameRoot(journal.to.root, ctx.installation) && proofStands(ctx, journal) && !["old", "vacant", "external"].includes(optional(() => classifyLive(journal).kind));
  }) ?? ctx.proofSeen === true;
  if (!stands) return result;
  const reason = result.error ? ": " + (result.error.message ?? result.error) : ".";
  return { ...safeMode("rollback-proof-open", "The new version was not started, because its prepared rollback could not be called off" + reason), error: result.error, installation: ctx.installation };
}

/**
 * Whether the launch line runs the launcher of this very installation, and that one knows how to recover. The ocx that a
 * service names comes from the PATH, so it can also belong to another installation or be the shim of a version manager.
 * What cannot be read is not that launcher. This never throws, because the checks after an error ask it as well.
 */
function launcherRuns(ctx, root) {
  if (ctx.launcher === undefined || ctx.mode !== "start" || root === undefined) return false;
  return optional(() => realpathSync.native(ctx.launcher) === realpathSync.native(join(root, "bin", "ocx.mjs"))
    && fileSize(join(root, "src", "update", "launcher-update-flow.mjs")) > 0) === true;
}

/**
 * On Linux the launch line can run bin/ocx.mjs, which settles an interrupted rollback or state restore itself, with the
 * snapshot, or refuses to start. Nothing here may get ahead of it while there is such a launcher in the slot.
 */
function launcherSettles(ctx, journal) {
  if (!launcherRuns(ctx, journal.to.root)) return false;
  return journal.phase === "rolling_back" || restoreState({ ...ctx, interrupted: new Set(), onHold: undefined }, journal) === "interrupted";
}

async function select(ctx, round = 1) {
  assertPlainFolder(updateFolder(ctx));
  const unfinished = restoreOfHome(ctx);
  const journal = readJournal(ctx);
  // Only an open update can finish its own restore, or wait for it. Any other one ends this run before it writes anything.
  const own = journal && OPEN_PHASES.has(journal.phase) && journal.snapshot !== undefined && sameRoot(journal.to.root, ctx.root);
  if (unfinished && !(own && basename(journal.snapshot) === basename(unfinished))) return restoreRefusal(unfinished);
  if (!journal) {
    if (ctx.mode !== "repair" || !lstatOrNull(journalFile(ctx))) return proceed("no-journal", undefined);
    return proceed("unknown-journal", "The update record cannot be read by this version. Nothing was changed: " + journalFile(ctx));
  }
  const root = ctx.root ?? (ctx.mode === "repair" ? journal.to.root : undefined);
  // Bun and pnpm replace their own folders and keep no previous version.
  if (!sameRoot(journal.to.root, root) || (journal.manager !== undefined && journal.manager !== "npm")) return proceed("other-installation", undefined);
  if (OPEN_PHASES.has(journal.phase) && launcherSettles(ctx, journal)) return proceed("left-to-launcher", undefined);
  ctx.installation = journal.to.root;
  if (journal.phase === "closed") return watchRestored(ctx, journal);
  if (journal.phase === "recovery_required") {
    if (classifyLive(journal).kind !== "vacant" || inspectPrevious(journal).good) return proceed("recovery-required", manualCommands(journal));
    return safeMode("no-usable-version", "No usable version is left. " + manualCommands(journal));
  }
  if (!OPEN_PHASES.has(journal.phase)) return proceed("nothing-to-do", undefined);
  // First of all, so that the supervisor knows of an unfinished restore whatever this process gets stuck in later.
  optional(() => restoreState(ctx, journal));
  if (journal.owner !== undefined && holderState(ctx, journal.owner) !== "gone") return stepAside(ctx, journal, "owner-alive", true);
  if (proofStands(ctx, journal)) holdProof(ctx);
  // Without a hook nobody here can finish the restore, so not even a dead lock is cleared. The owner is judged first,
  // because one that ends meanwhile has finished its records.
  const abandoned = ownerState(ctx, journal) === "gone";
  if (typeof ctx.prepareRollback !== "function" && restoreState(ctx, journal) === "interrupted") {
    return abandoned ? restoreRefusal(journal.snapshot) : stepAside(ctx, journal, "lock-busy", false);
  }
  const lock = acquireLock(ctx);
  if (!lock) {
    // Nobody clears a claim that is wrong, and without an installation there is nothing to start.
    if (ctx.wrongClaim && optional(() => classifyLive(journal).kind) === "vacant") {
      return safeMode("claim-unknown", "The installation folder is empty, and it cannot be repaired while this claim is there and cannot be judged: " + ctx.wrongClaim + ". " + manualCommands(journal));
    }
    return stepAside(ctx, journal, "lock-busy", false);
  }
  let session;
  try {
    const current = readJournal(ctx);
    if (current?.attempt === journal.attempt && current.phase === journal.phase && (current.owner === undefined || holderState(ctx, current.owner) === "gone")) {
      session = rollbackSession(ctx, current);
      return await decide(ctx, lock, current, session);
    }
  } finally {
    await session?.release();
    lock.release();
  }
  // Another process finished or took over while this one waited for the lock. Judge its record from the beginning.
  return round < 3 ? select(ctx, round + 1) : proceed("journal-changed", undefined);
}

/**
 * Run one selection. Resolves to {code, outcome, message} and never throws. An unexpected condition is code 0,
 * unless a state restore is known to be unfinished or the proof of a prepared rollback still stands.
 */
export async function runSelector(options) {
  let ctx;
  try {
    ctx = createContext(options);
    return holdForHome(ctx, holdForProof(ctx, holdForRestore(ctx, await select(ctx))));
  } catch (error) {
    const failed = { ...proceed("failed", "Nothing further was changed: " + (error?.message ?? error)), error, installation: ctx?.installation };
    return ctx ? holdForHome(ctx, holdForProof(ctx, holdForRestore(ctx, failed))) : failed;
  }
}

// ── Start surface ──

function say(message) {
  try { process.stderr.write("[opencodex selector] " + String(message).replace(/[\x00-\x1f\x7f-\x9f]+/g, " ") + "\n"); } catch { /* no log to write to */ }
}

/** Programs that can run the selector, best first: the installed Bun, a preserved Bun, the Node noted at installation. */
export function selectorRuntimeCandidates({ root, previousNames = [], installedBun, nodePath }) {
  const scope = dirname(root);
  return [
    { kind: "bun", path: installedBun ?? join(root, ...BUN_BINARY) },
    ...previousNames.filter(name => PREVIOUS_PREFIXES.some(prefix => name.startsWith(prefix)))
      .sort((left, right) => Number(right.startsWith(LKG_PREFIX)) - Number(left.startsWith(LKG_PREFIX)) || (left < right ? -1 : 1))
      .flatMap(name => [join(scope, name, basename(root), ...BUN_BINARY), join(scope, name, ...BUN_BINARY)].map(path => ({ kind: "previous-bun", path }))),
    ...(nodePath ? [{ kind: "node", path: nodePath }] : []),
  ];
}

/** The candidates that are really there. */
function usableRuntimes({ root, installedBun, nodePath }) {
  const previousNames = optional(() => readdirSync(dirname(root))) ?? [];
  const usable = ({ kind, path }) => (optional(() => fileSize(path)) ?? 0) >= (kind === "node" ? 1 : BUN_MIN_BYTES);
  return selectorRuntimeCandidates({ root, previousNames, installedBun, nodePath }).filter(usable);
}

/** The first of them, or null. Node is never required. */
export function selectSelectorRuntime(options) { return usableRuntimes(options)[0] ?? null; }

/** The port that the launch line passes on, which can be another one than the configured port. */
function portArgument(port) {
  if (port !== undefined && !validPort(port)) throw failure("unusable port for a service definition", "ESELECTORPORT");
  return port === undefined ? "" : " --port " + port;
}

/** A POSIX folder name may hold a tab or a line break, and the quoting of systemd and of a plist keeps them. */
function assertInvocationPaths(paths, forbidden = /\0/) {
  for (const path of paths) if (typeof path !== "string" || path === "" || forbidden.test(path)) throw failure("unusable path for a service definition", "ESELECTORPATH");
}

/**
 * "selector ; existing launch line" for /bin/sh, with the existing line unchanged at the end.
 * The parent shell creates OCX_START_ID, so the selector and the started process share it. A subshell keeps
 * everything else apart. Code 75 never reaches the existing line: safe mode runs in its place, or nothing does.
 * "launcher" is the ocx that the existing line runs, if it runs one. Messages go to the file "log", or to where the service manager writes the error output.
 */
export function posixSelectorInvocation({ home, root, nodePath, installedBun, log, launcher, port, existing, actOnStartFailures = false }) {
  assertInvocationPaths([home, root, ...[nodePath, installedBun, log, launcher].filter(Boolean)]);
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  const bun = BUN_BINARY.join("/");
  const preserved = PREVIOUS_PREFIXES.map(prefix => quote(dirname(root)) + "/" + prefix + "*/");
  const runtimes = [
    quote(installedBun ?? root + "/" + bun), ...preserved.flatMap(folder => [folder + quote(basename(root)) + "/" + bun, folder + bun]), ...(nodePath ? [quote(nodePath)] : []),
  ];
  const target = "--home " + quote(home) + " --root " + quote(root);
  const start = "start " + target + (launcher ? " --launcher " + quote(launcher) : "") + portArgument(port) + (actOnStartFailures ? " --act-on-start-failures" : "");
  return [
    "OCX_START_ID=\"$(od -An -N16 -tx1 /dev/urandom 2>/dev/null | tr -d ' \\n')\"",
    "export OCX_START_ID",
    // Windows makes no difference between upper and lower case, a shell and most programs do.
    // A log that cannot be opened must not keep the selector from running.
    "( " + (log ? "( : >>" + quote(log) + " ) 2>/dev/null && exec 2>>" + quote(log) + "; " : "") + "unset " + [...PRIVATE_VARIABLES, ...PRIVATE_VARIABLES.slice(1).map(name => name.toLowerCase())].join(" ") + "; cd " + quote(home + "/update") + " 2>/dev/null && [ -f selector.mjs ] || exit 0"
      + "; for ocx_rt in " + runtimes.join(" ")
      + "; do [ -f \"$ocx_rt\" ] && [ -x \"$ocx_rt\" ] || continue"
      + "; case \"$ocx_rt\" in " + (nodePath ? quote(nodePath) + ") ;; " : "") + "*) [ \"$(wc -c < \"$ocx_rt\")\" -ge " + BUN_MIN_BYTES + " ] || continue;; esac"
      + "; \"$ocx_rt\" " + quote(home + "/update/selector.mjs") + " " + start + " </dev/null"
      + "; ocx_code=$?"
      + "; [ \"$ocx_code\" -eq 0 ] && exit 0"
      + "; [ \"$ocx_code\" -eq 75 ] || continue"
      + "; [ -f safe-mode.mjs ] || { echo '[opencodex selector] Safe mode is not installed. OpenCodex was not started.' >&2; exit 75; }"
      + "; \"$ocx_rt\" " + quote(home + "/update/safe-mode.mjs") + " " + target + " </dev/null && exit 74"
      + "; exit 75; done; exit 0 )",
    "case $? in 74) exit 0;; 75) exit 75;; esac",
    existing,
  ].join("; ");
}

/**
 * The same for the Windows .cmd wrapper. "before" goes directly in front of the existing launch line and
 * "routines" to the end of the file. The labels are those the wrapper already has: one that starts its loop
 * again and one that ends it. "escape" turns a path into batch text and may use environment indirection. Messages go to
 * the file in the variable that "logVariable" names.
 */
export function windowsSelectorLines({ home, root, nodePath, installedBun, port, actOnStartFailures = false, logVariable, loopLabel = "loop", stoppedLabel = "stopped", escape = value => value.replaceAll("%", "%%") }) {
  assertInvocationPaths([home, root, ...(nodePath ? [nodePath] : []), ...(installedBun ? [installedBun] : [])], /[\x00-\x1f]/);
  const path = (...parts) => {
    const text = parts.join("\\");
    if (text.includes("\"")) throw failure("unusable path for a service definition", "ESELECTORPATH");
    return escape(text);
  };
  const scope = root.replace(/[\\/][^\\/]+$/, ""), name = root.slice(scope.length + 1);
  const log = logVariable ? " >>\"%" + logVariable + "%\" 2>&1" : "";
  const attempt = (runtime, minimum = BUN_MIN_BYTES) => ["set \"OCX_SEL_RT=" + runtime + "\"", "set \"OCX_SEL_MIN=" + minimum + "\"", "call :ocx_selector_try"];
  return {
    before: [
      "set \"OCX_START_ID=%RANDOM%-%RANDOM%-%RANDOM%-%RANDOM%-%TIME%\"",
      "call :ocx_selector",
      "if \"%ERRORLEVEL%\"==\"74\" goto " + stoppedLabel,
      "if \"%ERRORLEVEL%\"==\"75\" goto ocx_selector_hold",
    ],
    routines: [
      ":ocx_selector_hold",
      "echo [opencodex selector] OpenCodex was not started. Trying again in 5s." + log,
      "ping -n 6 127.0.0.1 >nul",
      "goto " + loopLabel,
      ":ocx_selector",
      "setlocal DisableDelayedExpansion",
      ...PRIVATE_VARIABLES.map(name => "set \"" + name + "=\""),
      "set \"OCX_SEL_CODE=0\"",
      "set \"OCX_SEL_DONE=\"",
      "set \"OCX_SEL_HOME=" + path(home) + "\"",
      "set \"OCX_SEL_ROOT=" + path(root) + "\"",
      "if not exist \"%OCX_SEL_HOME%\\update\\selector.mjs\" goto ocx_selector_end",
      // Bun reads settings from the folder it starts in. The end of the routine returns to the previous one.
      "cd /d \"%OCX_SEL_HOME%\\update\"",
      ...attempt(installedBun ? path(installedBun) : path(root, ...BUN_BINARY)),
      ...PREVIOUS_PREFIXES.flatMap(prefix => [
        "for /d %%L in (\"" + path(scope, prefix + "*") + "\") do (",
        ...attempt("%%~fL\\" + path(name, ...BUN_BINARY)).map(line => "  " + line),
        ...attempt("%%~fL\\" + path(...BUN_BINARY)).map(line => "  " + line),
        ")",
      ]),
      ...(nodePath ? attempt(path(nodePath), 1) : []),
      ":ocx_selector_end",
      "endlocal & exit /b %OCX_SEL_CODE%",
      ":ocx_selector_try",
      "if defined OCX_SEL_DONE exit /b 0",
      "if not exist \"%OCX_SEL_RT%\" exit /b 0",
      "set \"OCX_SEL_BYTES=\"",
      "for %%F in (\"%OCX_SEL_RT%\") do set \"OCX_SEL_BYTES=%%~zF\"",
      "if not defined OCX_SEL_BYTES exit /b 0",
      "if %OCX_SEL_BYTES% LSS %OCX_SEL_MIN% exit /b 0",
      "\"%OCX_SEL_RT%\" \"%OCX_SEL_HOME%\\update\\selector.mjs\" start --home \"%OCX_SEL_HOME%\" --root \"%OCX_SEL_ROOT%\"" + portArgument(port) + (actOnStartFailures ? " --act-on-start-failures" : "") + " <nul" + log,
      "set \"OCX_SEL_LAST=%ERRORLEVEL%\"",
      "if \"%OCX_SEL_LAST%\"==\"0\" set \"OCX_SEL_DONE=1\"",
      "if not \"%OCX_SEL_LAST%\"==\"75\" exit /b 0",
      "set \"OCX_SEL_DONE=1\"",
      "set \"OCX_SEL_CODE=75\"",
      "if not exist \"%OCX_SEL_HOME%\\update\\safe-mode.mjs\" exit /b 0",
      "\"%OCX_SEL_RT%\" \"%OCX_SEL_HOME%\\update\\safe-mode.mjs\" --home \"%OCX_SEL_HOME%\" --root \"%OCX_SEL_ROOT%\" <nul" + log,
      "if not errorlevel 1 set \"OCX_SEL_CODE=74\"",
      "exit /b 0",
    ],
  };
}

/** What a worker writes to its otherwise unused standard output, at once, when it sees that nothing may start for now. */
const HOLD = "[hold]\n";
const USAGE = "Usage: selector.mjs repair [--home <folder>] [--root <installation>] | start --home <folder> --root <installation> [--launcher <ocx>] [--port <n>] [--act-on-start-failures]";
const REPAIR_DONE = new Set(["no-journal", "other-installation", "nothing-to-do", "restored", "cancelled", "closed", "new-version-in-place"]);

export function parseSelectorArguments(argv, entry) {
  const options = { worker: false, mode: undefined, home: dirname(dirname(entry)), root: undefined, launcher: undefined, port: undefined, actOnStartFailures: false, budgetMs: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--worker") options.worker = true;
    else if (argument === "--act-on-start-failures") options.actOnStartFailures = true;
    else if (options.mode === undefined && (argument === "start" || argument === "repair")) options.mode = argument;
    else if ((argument === "--home" || argument === "--root" || argument === "--launcher") && isAbsolute(argv[index + 1] ?? "")) options[argument.slice(2)] = resolve(argv[index += 1]);
    else if (argument === "--port" && validPort(Number(argv[index + 1]))) options.port = Number(argv[index += 1]);
    else if (argument === "--budget-ms" && Number(argv[index + 1]) > 0) options.budgetMs = Number(argv[index += 1]);
    else return null;
  }
  return options.mode ? options : null;
}

/** The environment may shorten the limit, never extend it. */
export function selectorTimeout(value) {
  const requested = Number(value);
  return Number.isFinite(requested) && requested > 0 ? Math.min(requested, SELECTOR_TIMEOUT_MS) : SELECTOR_TIMEOUT_MS;
}

/**
 * Run the selection in a child and stop waiting in time, even when a blocked system call keeps the child from
 * ending. Resolves to its exit code, or null when it failed, was killed or did not finish. A worker that reported an
 * unfinished state restore or a standing proof and then came to no decision means safe mode.
 */
export function superviseSelector({ entry, args, timeoutMs = SELECTOR_TIMEOUT_MS, execPath = process.execPath }) {
  return new Promise(finish => {
    let child;
    try {
      child = spawn(execPath, [entry, "--worker", ...args, "--budget-ms", String(timeoutMs * 0.85)],
        { cwd: dirname(entry), stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
    } catch { finish(null); return; }
    let reported = "";
    child.stdout.setEncoding("utf8").on("data", text => { if (!reported.includes(HOLD)) reported = (reported + text).slice(-4_096); });
    child.stdout.on("error", () => { /* what arrived before still counts */ });
    const stop = setTimeout(() => { say("the selector took too long and was stopped"); try { child.kill("SIGKILL"); } catch { /* it just ended */ } }, timeoutMs * 0.95);
    const giveUp = setTimeout(() => end(null), timeoutMs);
    const decided = code => code === SELECTOR_EXIT.proceed || code === SELECTOR_EXIT.safeMode;
    const end = code => {
      clearTimeout(stop);
      clearTimeout(giveUp);
      finish(!decided(code) && reported.includes(HOLD) ? SELECTOR_EXIT.safeMode : code);
    };
    child.once("error", () => end(null));
    child.once("exit", code => { if (decided(code)) end(code); });
    // Only now has everything the worker reported arrived.
    child.once("close", code => end(code));
  });
}

function nodeOnMac({ platform = process.platform, underBun = Boolean(process.versions.bun) } = {}) {
  return platform === "darwin" && !underBun;
}

/**
 * Milliseconds a second try under Bun may take, or 0 for none. Node cannot read its own exact start identity on
 * macOS, and any Bun of this installation can. A decided safe mode stays decided, except where only the missing identity
 * kept a proof from being cleared. Without a Bun that one stays as well. Both tries share one budget.
 */
export function bunRetryBudget(result, remainingMs, host) {
  const wanted = nodeOnMac(host) && result.error?.code === "ESELECTORIDENTITY" && Boolean(result.installation);
  return wanted && (result.code === SELECTOR_EXIT.proceed || result.outcome === "rollback-proof-open") && remainingMs >= 1_000 ? Math.floor(remainingMs) : 0;
}

/** What a process of the selector passes on to the one that does the work. */
function sameArguments(options, root) {
  return [options.mode, "--home", options.home, ...(root ? ["--root", root] : []), ...(options.launcher ? ["--launcher", options.launcher] : []),
    ...(options.port ? ["--port", String(options.port)] : []), ...(options.actOnStartFailures ? ["--act-on-start-failures"] : [])];
}

async function runWorker(entry, { worker: _worker, budgetMs = SELECTOR_TIMEOUT_MS, ...options }) {
  // performance.now() counts from the start of this process, so a slow start uses up its own time.
  const result = await runSelector({
    ...options, budgetMs: budgetMs - performance.now(), startId: process.env.OCX_START_ID, onHold: () => { writeSync(1, HOLD); },
  });
  const decisions = options.mode === "start" ? [SELECTOR_EXIT.proceed, SELECTOR_EXIT.safeMode] : [0, 1];
  let tried = false;
  for (const bun of bunRetryBudget(result, budgetMs - performance.now()) > 0 ? usableRuntimes({ root: result.installation }) : []) {
    // One that does not run or crashes has decided nothing, so the next one is asked.
    const retryMs = bunRetryBudget(result, budgetMs - performance.now());
    if (retryMs === 0) break;
    tried = true;
    const args = ["--worker", ...sameArguments(options, result.installation)];
    const { status } = spawnSync(bun.path, [entry, ...args, "--budget-ms", String(retryMs)], { stdio: ["ignore", "inherit", "inherit"], timeout: retryMs, killSignal: "SIGKILL" });
    if (decisions.includes(status)) return status;
  }
  // What one of them reported before it crashed still counts, so this may be no decision to start.
  if (tried && result.code === SELECTOR_EXIT.proceed) return 1;
  if (result.message) say(result.message);
  if (options.mode === "start") return result.code;
  if (!result.message) say("There is no interrupted update to repair.");
  return REPAIR_DONE.has(result.outcome) ? 0 : 1;
}

async function main(entry) {
  const argv = process.argv.slice(2);
  const options = parseSelectorArguments(argv, entry);
  if (!options) { say(USAGE); return argv[0] === "repair" ? 1 : 0; }
  if (options.worker) return await runWorker(entry, options);
  const args = sameArguments(options, options.root);
  const code = await superviseSelector({ entry, args, timeoutMs: selectorTimeout(process.env.OCX_SELECTOR_TIMEOUT_MS) });
  if (options.mode === "repair") return code === 0 ? 0 : 1;
  return code === SELECTOR_EXIT.safeMode ? code : 0;
}

/** Inside a bundle import.meta.url names the whole program, so the name of the file has to be right as well. */
function startedDirectly() {
  try {
    const file = realpathSync(fileURLToPath(import.meta.url));
    return basename(file) === "selector.mjs" && realpathSync(process.argv[1]) === file;
  } catch { return false; }
}

if (startedDirectly()) {
  // The typed path, so that a linked update folder is noticed where the runtime keeps it.
  // A worker that fails has decided nothing. Its supervisor knows what it reported before.
  main(resolve(process.argv[1])).then(code => process.exit(code), () => process.exit(["repair", "--worker"].includes(process.argv[2]) ? 1 : 0));
}
