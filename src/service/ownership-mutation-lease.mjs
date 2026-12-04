import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { holderPidMayBeAlive, observeRecordedHolder, selfHolderIdentity, startIdentityOf } from "../lib/process-holder.mjs";
import { publishOwnerDirectory } from "../lib/owner-directory.mjs";

const WAIT_MS = 2_000;
const POLL_MS = 20;
const STALE_MS = 30_000;
const PROCESS_INSTANCE = randomUUID();
const held = new Map();
const delegatedTokens = new Map();
const sleeper = new Int32Array(new SharedArrayBuffer(4));
export const OWNERSHIP_MUTATION_LEASE_TOKEN_ENV = "OCX_OWNERSHIP_MUTATION_LEASE_TOKEN";

export function ownershipMutationLeaseChildEnvironment(environment, token) {
  return { ...environment, [OWNERSHIP_MUTATION_LEASE_TOKEN_ENV]: token };
}

export function unprivilegedOwnershipMutationEnvironment(environment) {
  const child = { ...environment };
  delete child[OWNERSHIP_MUTATION_LEASE_TOKEN_ENV];
  return child;
}

function sleep(ms) { Atomics.wait(sleeper, 0, 0, ms); }

/**
 * Whether a recorded lease holder may still run. A record that carries its holder's identity (from this
 * version on) is gone only on positive evidence (src/lib/process-holder.mjs): ESRCH or a differing creation
 * identity in a proven PID space. An older record, or a PID read from an incomplete owner file name, keeps
 * the ESRCH rule. `options.processAlive` is a test seam that decides by PID alone.
 */
function holderMayLive(pid, startTime, ownerScope, options) {
  if (options.processAlive) return options.processAlive(pid);
  if (ownerScope === undefined) return holderPidMayBeAlive(pid, options.holder);
  return observeRecordedHolder({ pid, startTime, ownerScope }, options.holder) !== "gone";
}

function ownerMayLive(record, options) {
  return holderMayLive(record.pid, record.startTime, record.ownerScope, options);
}

function delegateMayLive(record, options) {
  return holderMayLive(record.delegatePid, record.delegateStartTime, record.ownerScope, options);
}

const isText = value => typeof value === "string" && value.length > 0 && value.length <= 80;
const isScope = value => typeof value === "object" && value !== null && !Array.isArray(value);

function leasePath(statePaths) {
  const authority = statePaths.at(-1);
  if (!authority) throw new Error("cannot acquire ownership mutation lease without a service-state path");
  try { return `${realpathSync.native(authority)}.mutation.lock`; }
  catch {
    try { return join(realpathSync.native(dirname(authority)), `${basename(authority)}.mutation.lock`); }
    catch { return `${authority}.mutation.lock`; }
  }
}

/** The same path used by acquisition, for conservative read-only inspection. */
export function ownershipMutationLeasePath(statePaths) { return leasePath(statePaths); }

/**
 * Owner files are `v2-…` from this version on: the record carries its holder's identity, and older readers,
 * which parse only `v1-`, never reclaim it by a PID-only rule. `v1-` records are an older writer's.
 */
function ownerName(record) {
  return `v${record.version}-${record.pid}-${record.processInstance}-${record.token}.json`;
}

function parseOwnerName(name) {
  const match = /^v([12])-([1-9][0-9]*)-[0-9a-f-]+-[0-9a-f-]+[.]json$/i.exec(name);
  if (!match) return null;
  const pid = Number(match[2]);
  return Number.isSafeInteger(pid) && pid > 0 ? { version: Number(match[1]), pid } : null;
}

function readOwner(path) {
  try {
    const lock = lstatSync(path);
    if (!lock.isDirectory()) return null;
    const entries = readdirSync(path);
    if (entries.length !== 1) return null;
    const ownerPath = join(path, entries[0]);
    const owner = lstatSync(ownerPath);
    if (!owner.isFile() || owner.size > 4096) return null;
    const record = JSON.parse(readFileSync(ownerPath, "utf8"));
    if ((record?.version !== 1 && record?.version !== 2) || !Number.isSafeInteger(record.pid) || record.pid <= 0
      || typeof record.processInstance !== "string" || !record.processInstance
      || typeof record.token !== "string" || !record.token
      || (record.startTime !== undefined && !isText(record.startTime))
      || (record.delegateStartTime !== undefined && !isText(record.delegateStartTime))
      || (record.ownerScope !== undefined && !isScope(record.ownerScope))
      || (record.version === 2) !== (record.ownerScope !== undefined)
      || !Number.isFinite(record.createdAt) || entries[0] !== ownerName(record)) return null;
    const currentLock = lstatSync(path);
    const currentOwner = lstatSync(ownerPath);
    if (currentLock.dev !== lock.dev || currentLock.ino !== lock.ino
      || currentOwner.dev !== owner.dev || currentOwner.ino !== owner.ino
      || currentOwner.size !== owner.size) return null;
    return { path, ownerPath, record, lockDev: lock.dev, lockIno: lock.ino, ownerDev: owner.dev, ownerIno: owner.ino, ownerSize: owner.size, mtimeMs: owner.mtimeMs };
  } catch { return null; }
}

function sameOwner(left, right) {
  return left.record.token === right.record.token
    && left.record.pid === right.record.pid
    && left.record.processInstance === right.record.processInstance
    && left.lockDev === right.lockDev && left.lockIno === right.lockIno
    && left.ownerDev === right.ownerDev && left.ownerIno === right.ownerIno
    && left.ownerSize === right.ownerSize;
}

/**
 * A lease directory without one complete owner record. Published whole from this version on, such a
 * directory comes from an older writer, which keeps the older rule; a `v2-` owner file that cannot be
 * read keeps the lease (`identified`).
 */
function readIncompleteOwner(path) {
  try {
    const lock = lstatSync(path);
    if (!lock.isDirectory()) return null;
    const entries = readdirSync(path);
    if (entries.length === 0) return { path, ownerPath: null, pid: null, mtimeMs: lock.mtimeMs };
    if (entries.length !== 1) return null;
    const parsed = parseOwnerName(entries[0]);
    if (!parsed) return null;
    const ownerPath = join(path, entries[0]);
    const owner = lstatSync(ownerPath);
    if (!owner.isFile()) return null;
    return { path, ownerPath, pid: parsed.pid, mtimeMs: owner.mtimeMs, ...(parsed.version === 2 ? { identified: true } : {}) };
  } catch { return null; }
}

/** The current executable at the recorded PID, identity unverified; null if unreadable within a second. */
function processImage(pid) {
  try {
    // This module also runs in the Node npm/pnpm launcher, before Bun is available.
    // Without a kernel-backed system-directory resolver, omit the optional Windows
    // image label rather than searching the caller's directory/PATH or trusting env roots.
    // PID, liveness, age and lease ownership decisions do not depend on this label.
    if (process.platform === "win32") return null;
    const listed = spawnSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8", timeout: 1_000 });
    const command = (listed.stdout ?? "").trim();
    return listed.status === 0 && command ? basename(command) : null;
  } catch { return null; }
}

/**
 * The recorded owner of the lease directory at `path`, read as stale recovery reads it, or null
 * when no lock directory exists. `pid` is null when the directory has no parseable owner; `age`
 * uses the same clock as reclamation (the later of the record's creation and its file mtime).
 * Liveness and image describe the current process at the recorded PID; its identity is not verified.
 */
function leaseHolder(path, now, options, image) {
  if (!existsSync(path)) return null;
  const observed = readOwner(path);
  const incomplete = observed ? null : readIncompleteOwner(path);
  // Neither reader matched: the holder may have released between these reads. Report a free
  // lease then, not an unreadable one.
  if (!observed && !incomplete && !existsSync(path)) return null;
  const pid = observed?.record.pid ?? incomplete?.pid ?? null;
  const since = observed ? Math.max(observed.record.createdAt, observed.mtimeMs) : incomplete?.mtimeMs ?? null;
  const delegate = observed?.record.delegatePid;
  const delegateValid = delegate === undefined || (Number.isSafeInteger(delegate) && delegate > 0);
  const holderAlive = pid === null || incomplete?.identified ? null
    : observed ? ownerMayLive(observed.record, options) : holderMayLive(pid, undefined, undefined, options);
  const live = !delegateValid ? null : holderAlive === null ? null : holderAlive || (delegate !== undefined && delegateMayLive(observed.record, options));
  return {
    path,
    pid,
    delegatePid: delegateValid ? delegate ?? null : null,
    holderAlive,
    alive: live,
    holderKind: observed?.record.holderKind ?? null,
    image: holderAlive ? image(pid) : null,
    ageMs: since === null ? null : Math.max(0, now() - since),
    record: observed ? "complete" : incomplete?.ownerPath ? "incomplete" : incomplete ? "empty" : "unreadable",
  };
}

function describeHolder(holder) {
  const age = holder.ageMs === null ? "" : `, lease age ${Math.round(holder.ageMs / 1_000)}s`;
  if (holder.record === "unreadable") return "holder unknown: the lock directory does not hold exactly one owner file";
  if (holder.record === "empty") return `no owner file written yet${age}`;
  const state = holder.holderAlive ? ["alive", ...(holder.image ? [holder.image] : [])].join(", ") : "not alive";
  const partial = holder.record === "incomplete" ? ", owner record incomplete" : "";
  const delegate = holder.delegatePid === null ? "" : `, delegate PID ${holder.delegatePid} (identity unverified)`;
  return `recorded PID ${holder.pid} [${state}, identity unverified${partial}]${delegate}${age}`;
}

const RECLAIM_HINT = `stale leases are reclaimed after ${STALE_MS / 1_000}s once the recorded PID is no longer alive`;
function reclaimHint(holder) {
  return holder.delegatePid !== null || (holder.record === "complete" && holder.alive === null)
    ? `${RECLAIM_HINT} and any delegate is known absent or no longer alive` : RECLAIM_HINT;
}

/** The recorded lease owner for `statePaths`, identity unverified, or null if free. Reads only; never reclaims. */
export function inspectOwnershipMutationLease(statePaths, options = {}) {
  return leaseHolder(options.lockPath ?? leasePath(statePaths), options.now ?? Date.now, options, options.processImage ?? processImage);
}

/** One status line naming the recorded PID, identity unverified, or null when the lease is free. */
export function ownershipMutationLeaseStatusLine(statePaths, options = {}) {
  const holder = inspectOwnershipMutationLease(statePaths, options);
  if (!holder) return null;
  return `Runtime mutation lease busy at ${holder.path} (${describeHolder(holder)}); `
    + `opencodex waits for it to start or change service state, and ${reclaimHint(holder)}.`;
}

function createLeaseHandle(path, generation, token, options) {
  let released = false;
  return {
    token,
    addDelegate: pid => {
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("invalid mutation lease delegate pid");
      const current = held.get(path);
      const observed = readOwner(path);
      if (released || !current || current.generation !== generation || current.delegated || !observed || !sameOwner(current.snapshot, observed)) throw new Error("mutation lease is no longer held");
      const temporary = `${path}.${randomUUID()}.tmp`;
      let created = false;
      try {
        // The delegate's creation identity, read now while the caller still holds its child: a later
        // process given its PID is then told apart. Unreadable, the delegate keeps the ESRCH rule.
        const delegateStartTime = observed.record.ownerScope === undefined ? undefined : startIdentityOf(pid, options.holder);
        const next = { ...observed.record, delegatePid: pid, ...(delegateStartTime ? { delegateStartTime } : {}) };
        if (!delegateStartTime) delete next.delegateStartTime;
        writeFileSync(temporary, `${JSON.stringify(next)}\n`, { flag: "wx", mode: 0o600 });
        created = true;
        renameSync(temporary, observed.ownerPath);
        created = false;
        const updated = readOwner(path);
        if (!updated || updated.record.token !== token || updated.record.delegatePid !== pid) throw new Error("mutation lease delegate could not be verified");
        current.snapshot = updated;
      } finally {
        if (created) { try { unlinkSync(temporary); } catch (error) { if (error?.code !== "ENOENT") throw error; } }
      }
    },
    release: () => {
      if (released) return;
      released = true;
      release(path, generation, options);
    },
  };
}

function reclaim(path, now, options) {
  const observed = readOwner(path);
  const incomplete = observed ? null : readIncompleteOwner(path);
  if (!observed && !incomplete) return false;
  if (incomplete?.identified) return false;
  const createdAt = observed ? Math.max(observed.record.createdAt, observed.mtimeMs) : incomplete.mtimeMs;
  const pid = observed?.record.pid ?? incomplete.pid;
  const delegate = observed?.record.delegatePid;
  if (delegate !== undefined && (!Number.isSafeInteger(delegate) || delegate <= 0 || delegateMayLive(observed.record, options))) return false;
  if (now() - createdAt <= STALE_MS) return false;
  if (observed ? ownerMayLive(observed.record, options) : pid !== null && holderMayLive(pid, undefined, undefined, options)) return false;
  if (observed) {
    const current = readOwner(path);
    if (!current || !sameOwner(observed, current)) return false;
  }
  try {
    const ownerPath = observed?.ownerPath ?? incomplete.ownerPath;
    if (ownerPath) unlinkSync(ownerPath);
    rmdirSync(path);
    return true;
  } catch { return false; }
}

export function acquireOwnershipMutationLease(
  statePaths,
  options = {},
) {
  const path = options.lockPath ?? leasePath(statePaths);
  const nested = held.get(path);
  if (nested) {
    if (options.isolated) {
      const error = new Error("another operation owns the isolated mutation lease");
      error.code = "OWNERSHIP_MUTATION_LEASE_BUSY";
      error.holder = leaseHolder(path, options.now ?? Date.now, options, options.processImage ?? processImage);
      throw error;
    }
    nested.depth += 1;
    return createLeaseHandle(path, nested.generation, nested.snapshot.record.token, options);
  }
  const now = options.now ?? Date.now;
  const explicitJoinToken = options.joinToken;
  const envJoinToken = options.isolated ? undefined : process.env[OWNERSHIP_MUTATION_LEASE_TOKEN_ENV];
  const joinToken = options.isolated ? undefined : explicitJoinToken ?? envJoinToken ?? delegatedTokens.get(path);
  if (joinToken) {
    const owner = readOwner(path);
    if (owner?.record.token === joinToken && ownerMayLive(owner.record, options)) {
      delegatedTokens.set(path, joinToken);
      if (envJoinToken === joinToken) delete process.env[OWNERSHIP_MUTATION_LEASE_TOKEN_ENV];
      const generation = {};
      held.set(path, { depth: 1, snapshot: owner, delegated: true, generation });
      return createLeaseHandle(path, generation, joinToken, options);
    }
    delegatedTokens.delete(path);
    if (envJoinToken === joinToken) delete process.env[OWNERSHIP_MUTATION_LEASE_TOKEN_ENV];
    if (explicitJoinToken) throw new Error("ownership mutation lease delegation is invalid or no longer live");
  }
  const wait = options.waitMs ?? WAIT_MS;
  const deadline = now() + wait;
  if (!existsSync(dirname(path))) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  for (;;) {
    const record = {
      version: 2, pid: process.pid, processInstance: PROCESS_INSTANCE, token: randomUUID(), createdAt: now(),
      ...(options.holderKind ? { holderKind: options.holderKind } : {}), ...selfHolderIdentity(options.holder),
    };
    const ownerPath = join(path, ownerName(record));
    let published = false;
    try {
      published = publishOwnerDirectory(path, ownerName(record), `${JSON.stringify(record)}\n`);
      if (!published) throw Object.assign(new Error("ownership mutation lease is held"), { code: "EEXIST" });
      const snapshot = readOwner(path);
      // An older writer can enter a directory published over its own empty mkdir (rename replaces an
      // empty directory): neither record then verifies, and both back off as for a held lease.
      if (!snapshot || snapshot.record.token !== record.token) throw Object.assign(new Error("ownership mutation lease could not be verified"), { code: "EEXIST" });
      const generation = {};
      held.set(path, { depth: 1, snapshot, delegated: false, generation });
      return createLeaseHandle(path, generation, record.token, options);
    } catch (error) {
      if (published) {
        try { unlinkSync(ownerPath); } catch { /* partial owner is recovered after dead-PID proof */ }
        try { rmdirSync(path); } catch { /* owner entry or successor keeps the directory live */ }
      }
      if (error?.code !== "EEXIST") throw error;
      if (reclaim(path, now, options)) continue;
      if (now() >= deadline) {
        const holder = leaseHolder(path, now, options, options.processImage ?? processImage);
        const error = new Error(`another process owns the runtime mutation lease at ${path}`
          + (holder ? ` (${describeHolder(holder)}; ${reclaimHint(holder)})` : ""));
        error.code = "OWNERSHIP_MUTATION_LEASE_BUSY";
        error.holder = holder;
        throw error;
      }
      (options.sleep ?? sleep)(POLL_MS);
    }
  }
}

function release(path, generation, options) {
  const currentHeld = held.get(path);
  if (!currentHeld || currentHeld.generation !== generation) return;
  currentHeld.depth -= 1;
  if (currentHeld.depth > 0) return;
  held.delete(path);
  if (currentHeld.delegated) return;
  options.beforeRelease?.(path);
  try {
    const current = readOwner(path);
    if (!current || !sameOwner(currentHeld.snapshot, current)) return;
    unlinkSync(currentHeld.snapshot.ownerPath);
    rmdirSync(path);
  } catch { /* token-specific stale recovery handles an uncertain release */ }
}

export function withOwnershipMutationLease(statePaths, run, options = {}) {
  const lease = acquireOwnershipMutationLease(statePaths, options);
  try { return run(); }
  finally { lease.release(); }
}
