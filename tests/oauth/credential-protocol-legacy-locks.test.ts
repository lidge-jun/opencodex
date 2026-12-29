import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireCredentialLease, CredentialLeaseBusyError } from "../../src/oauth/credential-protocol/lease";
import { acquireLegacyLocks, blockTokenLock, lastingLegacyLock, wasLockAbandoned } from "../../src/oauth/credential-protocol/legacy-locks";
import { createOAuthFileLock } from "../../src/oauth/refresh-intent";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const savedHome = process.env.OPENCODEX_HOME;
let tmp = "", path = "";
beforeEach(() => {
  tmp = join(tmpdir(), "ocp1-legacy-" + Date.now() + "-" + Math.random().toString(16).slice(2));
  process.env.OPENCODEX_HOME = join(tmp, "ocx");
  mkdirSync(process.env.OPENCODEX_HOME, { recursive: true, mode: 0o700 });
  path = join(process.env.OPENCODEX_HOME, "a.lock");
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = savedHome;
  removeTreeWithRetry(tmp);
});

const GRANT = "a".repeat(64), OTHER = "b".repeat(64);
const STALE = 60_000;
/** The number of a process that has ended. */
const GONE = spawnSync(process.execPath, ["--version"]).pid;
const content = () => JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
const take = (extra: Partial<Parameters<typeof acquireLegacyLocks>[1]> = {}, paths = [{ path, staleMs: STALE }]) =>
  acquireLegacyLocks(paths, { grant: GRANT, waitMs: 0, ...extra });

describe("the lock of a used token that a login brings back", () => {
  const old = Date.now() - 2 * STALE;
  const leave = (extra: object) => {
    writeFileSync(path, JSON.stringify({ version: 1, createdAt: old, acquiredAt: old, ...extra }) + "\n");
    utimesSync(path, new Date(old), new Date(old));
  };
  test.each([["an older process", { pid: GONE }], ["a refresh of this version", { ownerId: "x", pid: GONE, kept: 0, grant: GRANT }]])("lasts also when %s left one behind", (_name, left) => {
    leave(left);
    blockTokenLock(path, GRANT);
    expect(lastingLegacyLock(path)).toBe(GRANT);
    expect(content().acquiredAt as number).toBeGreaterThan(Date.now() + 1_000 * STALE);
  });
  test("stops the login while this version works on the token without a lasting lock", async () => {
    leave({ ownerId: "x", pid: process.pid, kept: 0, grant: GRANT });
    const lease = await acquireCredentialLease(GRANT);
    try { expect(() => blockTokenLock(path, GRANT)).toThrow(CredentialLeaseBusyError); expect(content().ownerId).toBe("x"); } finally { lease.release(); }
    blockTokenLock(path, GRANT);
    expect(lastingLegacyLock(path)).toBe(GRANT);
  });
  test("is there already while a refresh of this version sends the token", async () => {
    leave({ ownerId: "x", pid: process.pid, kept: 1, grant: GRANT });
    const lease = await acquireCredentialLease(GRANT);
    try { blockTokenLock(path, GRANT); expect(content().ownerId).toBe("x"); } finally { lease.release(); }
  });
  test("stops the login while an older process still has it", async () => {
    const running = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { stdio: "ignore" });
    try {
      leave({ pid: running.pid });
      expect(() => blockTokenLock(path, GRANT)).toThrow(CredentialLeaseBusyError);
      expect(content().pid).toBe(running.pid!);
    } finally { running.kill("SIGKILL"); }
  });
});

describe("locks that older versions respect", () => {
  test("both formats of an older reader see a held lock", async () => {
    const before = Date.now();
    const locks = await take();
    // Codex locks are judged by acquiredAt, OAuth locks by createdAt or the file time.
    expect(content().acquiredAt as number).toBeGreaterThanOrEqual(before);
    expect(content().createdAt).toBe(content().acquiredAt);
    await expect(createOAuthFileLock({ path, waitTimeoutMs: 0, staleAfterMs: STALE }).acquire()).rejects.toThrow("Timed out");
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    locks.release();
    expect(existsSync(path)).toBe(false);
  });

  test("renewal rewrites the time in place and the lock can still be released", async () => {
    const locks = await take({ heartbeatMs: 20 });
    const inode = statSync(path).ino, size = statSync(path).size, first = content().acquiredAt as number;
    let torn = 0;
    const until = Date.now() + 200;
    while (Date.now() < until) { try { content(); } catch { torn += 1; } await Bun.sleep(1); }
    expect(content().acquiredAt as number).toBeGreaterThan(first);
    expect(content().createdAt).toBe(content().acquiredAt);
    expect([torn, statSync(path).ino, statSync(path).size]).toEqual([0, inode, size]);
    locks.release();
    expect(existsSync(path)).toBe(false);
  });

  test("a lock that somebody replaced is neither renewed nor removed", async () => {
    const locks = await take({ heartbeatMs: 10 });
    const theirs = JSON.stringify({ acquiredAt: 5, pid: 1 }) + "\n";
    // As an older process does it. Windows also refuses to rename a file over one that is open.
    unlinkSync(path);
    writeFileSync(path, theirs, { flag: "wx" });
    await Bun.sleep(40);
    locks.release();
    expect(readFileSync(path, "utf8")).toBe(theirs);
  });

  test("a fresh lock of an older version is waited for, then reported as retryable", async () => {
    writeFileSync(path, JSON.stringify({ acquiredAt: Date.now(), pid: 1 }) + "\n");
    await expect(take({ waitMs: 60 })).rejects.toBeInstanceOf(CredentialLeaseBusyError);
    const waiting = take({ waitMs: 5_000 });
    await Bun.sleep(30);
    renameSync(path, path + ".gone");
    (await waiting).release();
  });

  test("a stale lock of an older version is taken over, a half-written one is judged by its age", async () => {
    writeFileSync(path, JSON.stringify({ acquiredAt: Date.now() - STALE - 1, pid: GONE }) + "\n");
    utimesSync(path, new Date(Date.now() - STALE - 1), new Date(Date.now() - STALE - 1));
    (await take()).release();
    writeFileSync(path, "");
    await expect(take()).rejects.toBeInstanceOf(CredentialLeaseBusyError);
    utimesSync(path, new Date(Date.now() - STALE - 1), new Date(Date.now() - STALE - 1));
    (await take()).release();
  });

  test("the lease proves that a lock for the same token has no live owner", async () => {
    const now = Date.now();
    writeFileSync(path, JSON.stringify({ version: 1, ownerId: "dead", pid: 1, createdAt: now, acquiredAt: now, grant: GRANT }) + "\n");
    (await take()).release();
    writeFileSync(path, JSON.stringify({ version: 1, ownerId: "alive", pid: 1, createdAt: now, acquiredAt: now, grant: OTHER }) + "\n");
    const owner = await acquireCredentialLease(OTHER, { waitMs: 0 });
    await expect(take()).rejects.toBeInstanceOf(CredentialLeaseBusyError);
    owner.release();
  });

  const perToken = [{ path: "", staleMs: STALE, perToken: true }];
  const takeToken = (extra = {}) => { perToken[0]!.path = path; return take(extra, perToken); };
  test("a killed refresh with another token of the same account does not hold up the next one", async () => {
    const left = JSON.stringify({ version: 1, ownerId: "killed", pid: GONE, createdAt: Date.now(), acquiredAt: Date.now(), kept: 0, grant: OTHER }) + "\n";
    writeFileSync(path, left);
    // Its lease shows that it still runs.
    const lease = await acquireCredentialLease(OTHER, { waitMs: 0 });
    await expect(take({ waitMs: 60 })).rejects.toBeInstanceOf(CredentialLeaseBusyError);
    expect(readFileSync(path, "utf8")).toBe(left);
    lease.release();
    const locks = await take();
    expect(content().grant).toBe(GRANT);
    locks.release();
    expect(existsSync(path)).toBe(false);
    (await acquireCredentialLease(OTHER, { waitMs: 0 })).release();
  });

  test("a lock whose exchange still runs is not taken over after the clock was set forward", async () => {
    const lease = await acquireCredentialLease(OTHER, { waitMs: 0 });
    const running = await take({ grant: OTHER });
    try {
      setSystemTime(new Date(Date.now() + 10 * STALE));
      await expect(take({ waitMs: 60 })).rejects.toBeInstanceOf(CredentialLeaseBusyError);
      expect(content().grant).toBe(OTHER);
      running.beforeSend();
    } finally { setSystemTime(); }
    // Rewritten in place by another owner: the file is the same, but the lock is not ours any more.
    writeFileSync(path, JSON.stringify({ ...content(), ownerId: "another", grant: GRANT }) + "\n");
    expect(() => running.beforeSend()).toThrow(CredentialLeaseBusyError);
    running.release();
    lease.release();
    expect(content().ownerId).toBe("another");
  });

  test("a lock named after its token lasts from before the send until the token is safe", async () => {
    const locks = await takeToken({ heartbeatMs: 10 });
    expect(lastingLegacyLock(path)).toBeUndefined();
    locks.beforeSend();
    await Bun.sleep(40);
    expect(lastingLegacyLock(path)).toBe(GRANT);
    locks.release(new Set([path]));
    const inode = statSync(path).ino;
    utimesSync(path, new Date(1_000), new Date(1_000));
    await expect(createOAuthFileLock({ path, waitTimeoutMs: 0, staleAfterMs: STALE }).acquire()).rejects.toThrow("Timed out");
    // The next exchange of the token has it without ever removing the file.
    const again = await takeToken();
    expect(statSync(path).ino).toBe(inode);
    again.release();
    expect(existsSync(path)).toBe(false);
  });
  test("a lasting lock survives a later lock that is busy, and a caller that leaves", async () => {
    const second = path + "2";
    const first = await takeToken();
    first.beforeSend();
    first.release(new Set([path]));
    writeFileSync(second, JSON.stringify({ acquiredAt: Date.now(), pid: 1 }) + "\n");
    const both = [...perToken, { path: second, staleMs: STALE, perToken: true }];
    await expect(take({}, both)).rejects.toBeInstanceOf(CredentialLeaseBusyError);
    expect(lastingLegacyLock(path)).toBe(GRANT);
    await expect(take({ waitMs: 5_000, signal: AbortSignal.timeout(30) }, both)).rejects.toThrow();
    expect(lastingLegacyLock(path)).toBe(GRANT);
  });
  test("a lock named after an account never lasts", async () => {
    const locks = await take();
    locks.beforeSend();
    expect(lastingLegacyLock(path)).toBeUndefined();
    locks.release(new Set([path]));
    expect(existsSync(path)).toBe(false);
  });
  test("a lost lock stops the send", async () => {
    const locks = await takeToken();
    unlinkSync(path);
    writeFileSync(path, "{}", { flag: "wx" });
    expect(() => locks.beforeSend()).toThrow(CredentialLeaseBusyError);
    locks.release();
    expect(readFileSync(path, "utf8")).toBe("{}");
  });
  test("a lock that an older process removes after the takeover stops the send and is left alone", async () => {
    const old = new Date(Date.now() - STALE - 1);
    writeFileSync(path, JSON.stringify({ acquiredAt: old.getTime(), pid: GONE }) + "\n");
    utimesSync(path, old, old);
    const locks = await take();
    expect(wasLockAbandoned(path)).toBe(true);
    // The older process judged the abandoned lock before, removes the file now and has a new one.
    unlinkSync(path);
    const theirs = JSON.stringify({ acquiredAt: Date.now(), pid: 1 }) + "\n";
    writeFileSync(path, theirs);
    expect(() => locks.beforeSend()).toThrow(CredentialLeaseBusyError);
    locks.release();
    expect(readFileSync(path, "utf8")).toBe(theirs);
  });
  test("a stale lock of an older process that still runs is not taken over, whatever the clock says", async () => {
    // Suspended for minutes, it may have read the token already and send it when it goes on.
    const older = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "ignore"] });
    const lock = () => {
      // Long before the start of the process and of the system, as after the clock was set forward.
      writeFileSync(path, JSON.stringify({ version: 1, ownerId: "older", pid: older.pid, createdAt: 1_000 }) + "\n");
      utimesSync(path, new Date(1_000), new Date(1_000));
      return readFileSync(path, "utf8");
    };
    try {
      const bytes = lock();
      for (const perToken of [false, true]) {
        await expect(take({}, [{ path, staleMs: STALE, perToken }])).rejects.toMatchObject({ retryable: true, message: expect.stringContaining("PID " + older.pid) });
      }
      expect(readFileSync(path, "utf8")).toBe(bytes);
    } finally { older.kill("SIGKILL"); await older.exited; }
    lock();
    (await take()).release();
  });
  test.skipIf(process.platform === "win32")("a stale lock whose number belongs to another program or to this process is taken over", async () => {
    const other = Bun.spawn(["/bin/sleep", "60"], { stdio: ["ignore", "ignore", "ignore"] });
    try {
      for (const pid of [other.pid, process.pid]) {
        writeFileSync(path, JSON.stringify({ version: 1, ownerId: "older", pid, createdAt: 1_000 }) + "\n");
        utimesSync(path, new Date(1_000), new Date(1_000));
        (await take()).release();
      }
    } finally { other.kill("SIGKILL"); await other.exited; }
  });
  test("an abandoned lock is remembered for every later lock of the account", async () => {
    (await take()).release();
    expect(wasLockAbandoned(path)).toBe(false);
    const old = new Date(Date.now() - STALE - 1);
    writeFileSync(path, JSON.stringify({ createdAt: old.getTime(), pid: GONE }) + "\n");
    utimesSync(path, old, old);
    (await take()).release();
    (await take()).release();
    expect([wasLockAbandoned(path), wasLockAbandoned(path + "2")]).toEqual([true, false]);
  });
  test("making a lock last that is missing or lost reports a failure and can be repeated", async () => {
    const locks = await takeToken();
    unlinkSync(path);
    mkdirSync(path);
    await expect(locks.makeLasting(perToken)).rejects.toThrow();
    rmdirSync(path);
    await locks.makeLasting(perToken);
    expect(lastingLegacyLock(path)).toBe(GRANT);
    locks.release(new Set([path]));
    expect(lastingLegacyLock(path)).toBe(GRANT);
  });

  test("several locks are all taken or none", async () => {
    const second = path + "2";
    writeFileSync(second, JSON.stringify({ acquiredAt: Date.now(), pid: 1 }) + "\n");
    await expect(take({}, [{ path: second, staleMs: STALE }, { path, staleMs: STALE }])).rejects.toBeInstanceOf(CredentialLeaseBusyError);
    expect(existsSync(path)).toBe(false);
  });
});
