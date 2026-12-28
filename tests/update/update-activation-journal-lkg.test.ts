import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { repoPath } from "../helpers/repo-root";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
const TEST_TEMP_ROOT = join(process.cwd(), ".tmp", "u07a-tests");
import { join, resolve } from "node:path";
import {
  ACTIVATION_JOURNAL_SCHEMA,
  acquireActivationLock,
  archiveRecoveryJournal,
  beginActivationJournal,
  clearAbandonedActivationClaim,
  assertNoLinkPath,
  createUpdateRecord,
  journalLockPath,
  journalPath,
  publishActivationJournal,
  readActivationJournal,
  transitionActivationJournal,
} from "../../src/update/activation-journal.mjs";
import {
  assertTrustedDirectory,
  chooseLkgName,
  externalInstallDecision,
  observedInstallIdentity,
  failedName,
  isRollbackEligible,
  lkgName,
  parseLkgName,
  rollbackTwoAction,
} from "../../src/update/lkg.mjs";

let home: string;
const TEST_START_ID = process.platform === "linux"
  ? "linux:00000000-0000-0000-0000-000000000000:1"
  : process.platform === "darwin" ? "darwin:1:1" : "win32:1";

beforeEach(() => {
  mkdirSync(TEST_TEMP_ROOT, { recursive: true });
  home = mkdtempSync(join(TEST_TEMP_ROOT, "ocx-u07a-"));
  mkdirSync(join(home, "update"), { recursive: true });
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

function record(phase = "activating", overrides = {}) {
  return createUpdateRecord({
    attempt: "123e4567-e89b-12d3-a456-426614174000",
    revision: 0,
    phase,
    from: { root: join(home, "old"), version: "1.0.0", identity: "old" },
    to: { root: join(home, "live"), version: "2.0.0", identity: "new" },
    ...overrides,
  });
}

function lock() {
  return acquireActivationLock({
    home,
    processIdentity: { startTime: TEST_START_ID, ownerScope: { host: "test" } },
  });
}

describe("activation journal", () => {
  test("uses separate update and engine paths and absolute roots", () => {
    expect(journalPath(home)).toBe(join(home, "update", "journal.json"));
    expect(journalPath(home, "engine")).toBe(join(home, "update", "engine-switch.json"));
    expect(journalLockPath(home)).toBe(join(home, "update", "journal.lock"));
    expect(() => createUpdateRecord({ to: { root: "relative" } })).toThrow();
  });

  test("refuses a live owner and takes over only a positively dead owner", () => {
    writeFileSync(journalLockPath(home), JSON.stringify({ schema: 1, kind: "update", home, pid: 42, startId: TEST_START_ID, ownerScope: { host: "test" }, token: randomUUID(), acquiredAt: 0, expiresAt: 1 }));
    expect(() => acquireActivationLock({ home, now: () => 10_000, processAlive: () => true })).toThrow(/PID 42/);
    const deadHome = mkdtempSync(join(TEST_TEMP_ROOT, "ocx-u07a-dead-"));
    mkdirSync(join(deadHome, "update"));
    const deadToken = randomUUID();
    writeFileSync(journalLockPath(deadHome), JSON.stringify({ schema: 1, kind: "update", home: deadHome, pid: 42, startId: TEST_START_ID, ownerScope: { host: "test" }, token: deadToken, acquiredAt: 0, expiresAt: 1 }));
    const held = acquireActivationLock({ home: deadHome, now: () => 10_000, processAlive: () => false });
    expect(held.token).toBeTruthy();
    held.release();
    rmSync(deadHome, { recursive: true, force: true });
  });

  test("refuses a dead lock record for another home and incomplete lock evidence", () => {
    const wrongHome = mkdtempSync(join(TEST_TEMP_ROOT, "ocx-u07a-wrong-home-"));
    writeFileSync(journalLockPath(home), JSON.stringify({ schema: 1, kind: "update", home: wrongHome, pid: 42, startId: TEST_START_ID, ownerScope: { host: "test" }, token: randomUUID(), acquiredAt: 0, expiresAt: 1 }));
    expect(() => acquireActivationLock({ home, processAlive: () => false })).toThrow(/another or unknown home/);
    expect(existsSync(journalLockPath(home))).toBe(true);
    writeFileSync(journalLockPath(home), JSON.stringify({ pid: 42 }));
    expect(() => acquireActivationLock({ home, processAlive: () => false })).toThrow(/incomplete|unknown/);
    expect(existsSync(journalLockPath(home))).toBe(true);
    rmSync(wrongHome, { recursive: true, force: true });
  });

  test("shares the lock between update and engine journal lanes", () => {
    const engine = acquireActivationLock({ home, kind: "engine", processIdentity: { startTime: TEST_START_ID, ownerScope: { host: "test" } } });
    const update = acquireActivationLock({ home, kind: "update", processAlive: () => false, processIdentity: { startTime: TEST_START_ID, ownerScope: { host: "test" } } });
    expect(update.kind).toBe("update");
    update.release();
    engine.release();
  });

  test("explicitly clears an incomplete abandoned takeover claim only with force", () => {
    const deadHome = mkdtempSync(join(TEST_TEMP_ROOT, "ocx-u07a-claim-"));
    mkdirSync(join(deadHome, "update"));
    const token = randomUUID();
    writeFileSync(journalLockPath(deadHome), JSON.stringify({ schema: 1, kind: "update", home: deadHome, pid: 42, startId: TEST_START_ID, ownerScope: { host: "test" }, token, acquiredAt: 0, expiresAt: 1 }));
    mkdirSync(`${journalLockPath(deadHome)}.takeover.${token}`);
    expect(() => clearAbandonedActivationClaim({ home: deadHome, token, processAlive: () => false })).toThrow(/positive owner-death evidence/);
    expect(() => clearAbandonedActivationClaim({ home: deadHome, token, processAlive: () => false, force: true })).toThrow(/positive owner-death evidence/);
    rmSync(deadHome, { recursive: true, force: true });
  });

  test("clears a claim left after replacement publication when both recorded owners are dead", () => {
    const deadHome = mkdtempSync(join(TEST_TEMP_ROOT, "ocx-u07a-replaced-"));
    mkdirSync(join(deadHome, "update"));
    const oldToken = randomUUID();
    const newToken = randomUUID();
    writeFileSync(journalLockPath(deadHome), JSON.stringify({ schema: 1, kind: "update", home: deadHome, pid: 42, startId: TEST_START_ID, ownerScope: { host: "test" }, token: oldToken, acquiredAt: 0, expiresAt: 1 }));
    const claimPath = `${journalLockPath(deadHome)}.takeover.${oldToken}`;
    mkdirSync(claimPath);
    writeFileSync(join(claimPath, "claim.json"), JSON.stringify({ pid: 43, startId: TEST_START_ID, ownerScope: { host: "test" }, token: newToken, acquiredAt: 0 }));
    writeFileSync(journalLockPath(deadHome), JSON.stringify({ schema: 1, kind: "update", home: deadHome, pid: 43, startId: TEST_START_ID, ownerScope: { host: "test" }, token: newToken, acquiredAt: 0, expiresAt: 1 }));
    expect(clearAbandonedActivationClaim({ home: deadHome, token: oldToken, processAlive: () => false })).toBe(true);
    expect(existsSync(claimPath)).toBe(false);
    rmSync(deadHome, { recursive: true, force: true });
  });

  test("reconciles a complete dead temporary claim before admitting a new owner", () => {
    const deadHome = mkdtempSync(join(TEST_TEMP_ROOT, "ocx-u07a-temp-"));
    mkdirSync(join(deadHome, "update"));
    const oldToken = randomUUID();
    const claimToken = randomUUID();
    const lockPath = journalLockPath(deadHome);
    writeFileSync(lockPath, JSON.stringify({ schema: 1, kind: "update", home: deadHome, pid: 42, startId: TEST_START_ID, ownerScope: { host: "test" }, token: oldToken, acquiredAt: 0, expiresAt: 1 }));
    const tempPath = `${lockPath}.takeover.${oldToken}.tmp.${claimToken}`;
    mkdirSync(tempPath);
    writeFileSync(join(tempPath, "claim.json"), JSON.stringify({ pid: 43, startId: TEST_START_ID, ownerScope: { host: "test" }, token: claimToken, acquiredAt: 0 }));
    const held = acquireActivationLock({ home: deadHome, processAlive: () => false, processIdentity: { startTime: TEST_START_ID, ownerScope: { host: "test" } } });
    expect(held.token).toBeTruthy();
    expect(existsSync(tempPath)).toBe(false);
    held.release();
    rmSync(deadHome, { recursive: true, force: true });
  });

  test("an unwritten temporary claim is kept but gives nobody a right, so it blocks nobody", () => {
    const deadHome = mkdtempSync(join(TEST_TEMP_ROOT, "ocx-u07a-empty-temp-"));
    mkdirSync(join(deadHome, "update"));
    const oldToken = randomUUID();
    const claimToken = randomUUID();
    const lockPath = journalLockPath(deadHome);
    writeFileSync(lockPath, JSON.stringify({ schema: 1, kind: "update", home: deadHome, pid: 42, startId: TEST_START_ID, ownerScope: { host: "test" }, token: oldToken, acquiredAt: 0, expiresAt: 1 }));
    const tempPath = `${lockPath}.takeover.${oldToken}.tmp.${claimToken}`;
    mkdirSync(tempPath);
    acquireActivationLock({ home: deadHome, processAlive: () => false, processIdentity: { startTime: TEST_START_ID, ownerScope: { host: "test" } } }).release();
    expect(existsSync(tempPath)).toBe(true);
    rmSync(deadHome, { recursive: true, force: true });
  });

  test("a half-written temporary claim is kept and blocks nobody", () => {
    const deadHome = mkdtempSync(join(TEST_TEMP_ROOT, "ocx-u07a-malformed-temp-"));
    mkdirSync(join(deadHome, "update"));
    const oldToken = randomUUID();
    const claimToken = randomUUID();
    const lockPath = journalLockPath(deadHome);
    writeFileSync(lockPath, JSON.stringify({ schema: 1, kind: "update", home: deadHome, pid: 42, startId: TEST_START_ID, ownerScope: { host: "test" }, token: oldToken, acquiredAt: 0, expiresAt: 1 }));
    const tempPath = `${lockPath}.takeover.${oldToken}.tmp.${claimToken}`;
    mkdirSync(tempPath);
    writeFileSync(join(tempPath, "claim.json"), "{not-json");
    acquireActivationLock({ home: deadHome, processAlive: () => false, processIdentity: { startTime: TEST_START_ID, ownerScope: { host: "test" } } }).release();
    expect(existsSync(tempPath)).toBe(true);
    rmSync(deadHome, { recursive: true, force: true });
  });

  test("keeps incomplete parseable temporary claim evidence as a barrier", () => {
    const deadHome = mkdtempSync(join(TEST_TEMP_ROOT, "ocx-u07a-incomplete-temp-"));
    mkdirSync(join(deadHome, "update"));
    const oldToken = randomUUID();
    const claimToken = randomUUID();
    const lockPath = journalLockPath(deadHome);
    writeFileSync(lockPath, JSON.stringify({ schema: 1, kind: "update", home: deadHome, pid: 42, startId: TEST_START_ID, ownerScope: { host: "test" }, token: oldToken, acquiredAt: 0, expiresAt: 1 }));
    const tempPath = `${lockPath}.takeover.${oldToken}.tmp.${claimToken}`;
    mkdirSync(tempPath);
    writeFileSync(join(tempPath, "claim.json"), JSON.stringify({ pid: 43 }));
    expect(() => acquireActivationLock({ home: deadHome, processAlive: () => false })).toThrow(/incomplete/);
    expect(existsSync(tempPath)).toBe(true);
    rmSync(deadHome, { recursive: true, force: true });
  });

  test("keeps a temporary claim whose record token disagrees with its name", () => {
    const deadHome = mkdtempSync(join(TEST_TEMP_ROOT, "ocx-u07a-mismatch-temp-"));
    mkdirSync(join(deadHome, "update"));
    const oldToken = randomUUID();
    const nameToken = randomUUID();
    const recordToken = randomUUID();
    const lockPath = journalLockPath(deadHome);
    writeFileSync(lockPath, JSON.stringify({ schema: 1, kind: "update", home: deadHome, pid: 42, startId: TEST_START_ID, ownerScope: { host: "test" }, token: oldToken, acquiredAt: 0, expiresAt: 1 }));
    const tempPath = `${lockPath}.takeover.${oldToken}.tmp.${nameToken}`;
    mkdirSync(tempPath);
    writeFileSync(join(tempPath, "claim.json"), JSON.stringify({ pid: 43, startId: TEST_START_ID, ownerScope: { host: "test" }, token: recordToken, acquiredAt: 0 }));
    expect(() => acquireActivationLock({ home: deadHome, processAlive: () => false })).toThrow(/does not match/);
    expect(existsSync(tempPath)).toBe(true);
    rmSync(deadHome, { recursive: true, force: true });
  });

  test("does not publish a lock when its durable fsync fails", () => {
    expect(() => acquireActivationLock({
      home,
      processIdentity: { startTime: TEST_START_ID, ownerScope: { host: "test" } },
      fs: { fsyncSync: () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); } },
    })).toThrow(/disk full/);
    expect(existsSync(journalLockPath(home))).toBe(false);
  });

  test("preserves unknown kind and schema bytes exactly and refuses mutation", () => {
    const raw = Buffer.from('{"schema":99,"kind":"future","opaque":[1,2]}\n');
    writeFileSync(journalPath(home), raw);
    const observed = readActivationJournal({ home });
    expect(observed.status).toBe("unknown");
    expect(Buffer.from(observed.raw)).toEqual(raw);
    const held = lock();
    expect(() => transitionActivationJournal({ home, expectedAttempt: "x", expectedRevision: 0, lock: held })).toThrow(/unknown/);
    held.release();
    expect(readFileSync(journalPath(home))).toEqual(raw);
  });

  test("rejects symlinked homes and scope escapes", () => {
    const link = join(home, "link");
    symlinkSync(home, link, "junction");
    expect(() => assertNoLinkPath(link, { allowMissingLeaf: false })).toThrow();
    const held = lock();
    const outside = resolve(home, "..", "outside-live");
    const escaped = record("activating", { to: { root: outside, version: "2.0.0", identity: "new" } });
    expect(() => publishActivationJournal({ home, record: escaped, lock: held, scopeRoot: home })).toThrow(/outside/);
    held.release();
  });

  test("publishes before mutation and stops on CAS mismatch", () => {
    const held = lock();
    publishActivationJournal({ home, record: record(), lock: held, scopeRoot: home });
    const next = transitionActivationJournal({
      home, expectedAttempt: record().attempt, expectedRevision: 0, patch: { phase: "swapped" }, lock: held, scopeRoot: home,
    });
    expect(next.revision).toBe(1);
    expect(next.phase).toBe("swapped");
    expect(() => transitionActivationJournal({ home, expectedAttempt: record().attempt, expectedRevision: 0, patch: { phase: "closed" }, lock: held })).toThrow(/compare-and-swap/);
    held.release();
  });

  test("binds a lock to its home and refuses replacement over an active record", () => {
    const held = lock();
    publishActivationJournal({ home, record: record(), lock: held, scopeRoot: home });
    const other = mkdtempSync(join(TEST_TEMP_ROOT, "ocx-u07a-other-"));
    mkdirSync(join(other, "update"));
    expect(() => publishActivationJournal({ home: other, record: record(), lock: held, scopeRoot: other })).toThrow(/another home/);
    expect(() => publishActivationJournal({ home, record: record("closed"), lock: held, scopeRoot: home })).toThrow(/active or unknown/);
    held.release();
    rmSync(other, { recursive: true, force: true });
  });

  test("rejects a duck-typed lock even when its visible fields match", () => {
    const fake = { home, kind: "update", path: journalLockPath(home), assertHeld() {} };
    expect(() => publishActivationJournal({ home, record: record(), lock: fake, scopeRoot: home })).toThrow(/owner lock/);
  });

  test("rejects an object derived from a real lock handle", () => {
    const held = lock();
    const forged = Object.create(held, {
      home: { value: home }, kind: { value: "update" }, path: { value: journalLockPath(home) }, assertHeld: { value: () => {} },
    });
    expect(() => publishActivationJournal({ home, record: record(), lock: forged, scopeRoot: home })).toThrow(/owner lock/);
    held.release();
  });

  test("an ENOSPC/fsync failure before a move is fail-closed", () => {
    const held = lock();
    let renameCount = 0;
    const fs = {
      openSync,
      writeFileSync,
      closeSync,
      renameSync: () => { renameCount += 1; throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); },
      fsyncSync: () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); },
    };
    expect(() => publishActivationJournal({ home, record: record(), lock: held, scopeRoot: home, fs })).toThrow(/disk full/);
    expect(renameCount).toBe(0);
    expect(readActivationJournal({ home }).status).toBe("absent");
    held.release();
  });

  test("archives recovery only after integrity passes", () => {
    const held = lock();
    publishActivationJournal({ home, record: record(), lock: held, scopeRoot: home });
    transitionActivationJournal({ home, expectedAttempt: record().attempt, expectedRevision: 0, patch: { phase: "recovery_required" }, lock: held, scopeRoot: home });
    expect(() => archiveRecoveryJournal({ home, lock: held, scopeRoot: home, integrity: () => false })).toThrow(/integrity/);
    const archived = archiveRecoveryJournal({ home, lock: held, scopeRoot: home, integrity: () => true });
    expect(readFileSync(archived.archived)).toEqual(readFileSync(journalPath(home)));
    held.release();
  });

  test("starts a new attempt only after archiving a terminal journal", () => {
    const held = lock();
    publishActivationJournal({ home, record: record(), lock: held, scopeRoot: home });
    transitionActivationJournal({ home, expectedAttempt: record().attempt, expectedRevision: 0, patch: { phase: "closed" }, lock: held, scopeRoot: home });
    const next = beginActivationJournal({
      home,
      record: record("activating", { attempt: "223e4567-e89b-12d3-a456-426614174000" }),
      lock: held,
      scopeRoot: home,
    });
    expect(next.attempt).toBe("223e4567-e89b-12d3-a456-426614174000");
    expect(existsSync(join(home, "update", "attempts", record().attempt, "journal.json"))).toBe(true);
    held.release();
  });

  // Windows has no directory sync.
  test.skipIf(process.platform === "win32")("the folders of a new record and of its archive are durable before the record is replaced", () => {
    const held = lock();
    const events: string[] = [], update = join(home, "update"), attempts = join(update, "attempts");
    const fs = {
      openSync: (path: string, flags: string, mode?: number) => {
        if ([home, update].includes(path)) events.push(path === home ? "home" : existsSync(attempts) ? "update with attempts" : "update");
        return openSync(path, flags, mode);
      },
      renameSync: (from: string, to: string) => { if (to === journalPath(home)) events.push("record"); renameSync(from, to); },
    };
    beginActivationJournal({ home, record: record(), lock: held, scopeRoot: home, fs });
    expect(events).toEqual(["home", "record", "update"]);
    transitionActivationJournal({ home, expectedAttempt: record().attempt, expectedRevision: 0, patch: { phase: "closed" }, lock: held, scopeRoot: home });
    events.length = 0;
    beginActivationJournal({ home, record: record("activating", { attempt: "223e4567-e89b-12d3-a456-426614174000" }), lock: held, scopeRoot: home, fs });
    expect(events).toEqual(["update with attempts", "record", "update with attempts"]);
    held.release();
  });
});

describe("LKG and rollback policy", () => {
  test("uses LKG names and never uses backup names for failed attempts", () => {
    expect(lkgName("2.0.0")).toBe(".ocx-lkg-2.0.0");
    expect(failedName("123e4567-e89b-12d3-a456-426614174000")).toBe(".ocx-failed-123e4567-e89b-12d3-a456-426614174000");
    expect(parseLkgName(".ocx-lkg-2.0.0")?.version).toBe("2.0.0");
  });

  test("adds an attempt suffix only when the plain LKG collides", () => {
    mkdirSync(join(home, ".ocx-lkg-2.0.0"));
    expect(chooseLkgName(home, "2.0.0", "123e4567-e89b-12d3-a456-426614174000")).toBe(".ocx-lkg-2.0.0-123e4567-e89b-12d3-a456-426614174000");
    expect(chooseLkgName(home, "3.0.0", "123e4567-e89b-12d3-a456-426614174000")).toBe(".ocx-lkg-3.0.0");
  });

  test("permits rollback only for this journal's active phases", () => {
    for (const phase of ["activating", "swapped", "probation", "rolling_back"]) {
      expect(isRollbackEligible({ schema: 1, kind: "update", phase }).eligible).toBe(true);
    }
    expect(isRollbackEligible({ schema: 1, kind: "update", phase: "closed" }).eligible).toBe(false);
    expect(isRollbackEligible(undefined).eligible).toBe(false);
    expect(isRollbackEligible(undefined, { legacyFirstUpdate: true, serviceDefinitionRegistered: true }).reason).toBe("legacy-first-update");
    expect(isRollbackEligible(undefined, { legacyFirstUpdate: true, serviceDefinitionRegistered: false }).eligible).toBe(false);
  });

  test("cancels an external manual install and leaves it untouched", () => {
    const decision = externalInstallDecision({ root: join(home, "live"), version: "9.0.0", identity: "manual" }, { root: join(home, "live"), version: "2.0.0", identity: "ocx" });
    expect(decision).toEqual({ cancelled: true, reason: "external-install-detected" });
    expect(externalInstallDecision({ root: join(home, "live"), version: "2.0.0" }, { root: join(home, "live"), version: "2.0.0", identity: "ocx" }).reason).toBe("identity-unavailable");
  });

  test("swapped rollback validates the parked tree and does not overwrite a new destination", () => {
    const live = join(home, "live");
    const old = join(home, "old");
    const parked = join(home, ".ocx-failed-123e4567-e89b-12d3-a456-426614174000");
    mkdirSync(live); writeFileSync(join(live, "package.json"), JSON.stringify({ version: "2.0.0" }));
    mkdirSync(old); writeFileSync(join(old, "package.json"), JSON.stringify({ version: "1.0.0" }));
    const initial = record("activating", { from: { root: old, version: "1.0.0", identity: "old" }, to: { root: live, version: "2.0.0", identity: "new" } });
    const held = lock();
    publishActivationJournal({ home, record: initial, lock: held, scopeRoot: home });
    const journal = transitionActivationJournal({ home, expectedAttempt: initial.attempt, expectedRevision: 0, patch: { phase: "swapped" }, lock: held, scopeRoot: home });
    const result = rollbackTwoAction({ packageDir: live, parkedDir: parked, oldDir: old, journal, scopeRoot: home, journalHome: home, expectedRevision: 1, lock: held, inspect: path => ({ root: path, version: JSON.parse(readFileSync(join(path, "package.json"), "utf8")).version, identity: path === live ? "new" : path === old ? "old" : "new" }), rename: (from, to) => { renameSync(from, to); if (from === live) { mkdirSync(live); writeFileSync(join(live, "package.json"), JSON.stringify({ version: "manual" })); } } });
    expect(result.status).toBe("cancelled");
    expect(JSON.parse(readFileSync(join(live, "package.json"), "utf8")).version).toBe("manual");
    expect(existsSync(join(parked, "package.json"))).toBe(true);
    expect(existsSync(join(old, "package.json"))).toBe(true);
    held.release();
  });

  test("completes the ordinary two-action rollback and verifies the restored identity", () => {
    const live = join(home, "live");
    const old = join(home, "old");
    const parked = join(home, ".ocx-failed-123e4567-e89b-12d3-a456-426614174000");
    mkdirSync(live); writeFileSync(join(live, "package.json"), JSON.stringify({ version: "2.0.0" }));
    mkdirSync(old); writeFileSync(join(old, "package.json"), JSON.stringify({ version: "1.0.0" }));
    const initial = record("activating", { from: { root: old, version: "1.0.0", identity: "old" }, to: { root: live, version: "2.0.0", identity: "new" } });
    const held = lock();
    publishActivationJournal({ home, record: initial, lock: held, scopeRoot: home });
    const journal = transitionActivationJournal({ home, expectedAttempt: initial.attempt, expectedRevision: 0, patch: { phase: "swapped" }, lock: held, scopeRoot: home });
    const inspect = path => ({ root: path, version: JSON.parse(readFileSync(join(path, "package.json"), "utf8")).version, identity: JSON.parse(readFileSync(join(path, "package.json"), "utf8")).version === "2.0.0" ? "new" : "old" });
    const result = rollbackTwoAction({ packageDir: live, parkedDir: parked, oldDir: old, journal, scopeRoot: home, journalHome: home, expectedRevision: 1, lock: held, inspect, rename: renameSync });
    expect(result.status).toBe("restored");
    expect(JSON.parse(readFileSync(join(live, "package.json"), "utf8")).version).toBe("1.0.0");
    expect(JSON.parse(readFileSync(join(parked, "package.json"), "utf8")).version).toBe("2.0.0");
    held.release();
  });

  test("binds rollback to the fresh journal scope, revision, and identities before moving", () => {
    const live = join(home, "live");
    const old = join(home, "old");
    const parked = join(home, ".ocx-failed-123e4567-e89b-12d3-a456-426614174000");
    mkdirSync(live); writeFileSync(join(live, "package.json"), JSON.stringify({ version: "2.0.0" }));
    mkdirSync(old); writeFileSync(join(old, "package.json"), JSON.stringify({ version: "1.0.0" }));
    const journal = record("activating", { from: { root: old, version: "1.0.0", identity: "old" }, to: { root: live, version: "2.0.0", identity: "new" } });
    const held = lock();
    publishActivationJournal({ home, record: journal, lock: held, scopeRoot: home });
    const swapped = transitionActivationJournal({ home, expectedAttempt: journal.attempt, expectedRevision: 0, patch: { phase: "swapped" }, lock: held, scopeRoot: home });
    const inspect = path => ({ root: path, version: path === live ? "2.0.0" : "1.0.0", identity: path === live ? "new" : "old" });
    const common = {
      packageDir: live, parkedDir: parked, oldDir: old, journal: swapped, lock: held, scopeRoot: home,
      journalHome: home, inspect, rename: renameSync,
    };
    expect(rollbackTwoAction({ ...common, expectedRevision: 0 })).toEqual({ status: "pending_reconciliation", phase: "pre-park", reason: "rollback-journal-changed" });
    expect(rollbackTwoAction({ ...common, expectedRevision: 1, journal: { ...swapped, to: { ...swapped.to, identity: "other" } } })).toEqual({ status: "pending_reconciliation", phase: "pre-park", reason: "rollback-journal-changed" });
    const foreignScope = mkdtempSync(join(TEST_TEMP_ROOT, "ocx-u07a-scope-"));
    expect(rollbackTwoAction({ ...common, scopeRoot: foreignScope, expectedRevision: 0 })).toEqual({ status: "refused", reason: "rollback-out-of-scope" });
    expect(existsSync(live)).toBe(true);
    expect(existsSync(old)).toBe(true);
    held.release();
    rmSync(foreignScope, { recursive: true, force: true });
  });

  test("cancellation write failure reports pending reconciliation and makes no third move", () => {
    const live = join(home, "live");
    const old = join(home, "old");
    const parked = join(home, ".ocx-failed-123e4567-e89b-12d3-a456-426614174000");
    mkdirSync(live); writeFileSync(join(live, "package.json"), JSON.stringify({ version: "2.0.0" }));
    mkdirSync(old); writeFileSync(join(old, "package.json"), JSON.stringify({ version: "1.0.0" }));
    const initial = record("activating", { from: { root: old, version: "1.0.0", identity: "old" }, to: { root: live, version: "2.0.0", identity: "new" } });
    const held = lock();
    publishActivationJournal({ home, record: initial, lock: held, scopeRoot: home });
    const journal = transitionActivationJournal({ home, expectedAttempt: initial.attempt, expectedRevision: 0, patch: { phase: "swapped" }, lock: held, scopeRoot: home });
    const calls: string[] = [];
    let injected = 0;
    const result = rollbackTwoAction({
      packageDir: live, parkedDir: parked, oldDir: old, journal, scopeRoot: home, journalHome: home, expectedRevision: 1, lock: held,
      inspect: path => ({ root: path, version: JSON.parse(readFileSync(join(path, "package.json"), "utf8")).version, identity: path === old ? "old" : "new" }),
      // Only the record of the cancellation fails.
      journalFs: { writeFileSync: (fd: number, data: Uint8Array) => {
        if (Buffer.from(data).includes('"phase":"cancelled"')) { injected += 1; throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); }
        writeFileSync(fd, data);
      } },
      // Somebody installs a version by hand as soon as the live path is free.
      rename: (from, to) => { calls.push(from + "->" + to); renameSync(from, to); if (from === live) { mkdirSync(live); writeFileSync(join(live, "package.json"), JSON.stringify({ version: "9.0.0" })); } },
    });
    expect(injected).toBe(1);
    expect(result).toMatchObject({ phase: "parked", reason: expect.any(String) });
    expect(readFileSync(join(live, "package.json"), "utf8")).toContain("9.0.0");
    expect(result.status).toBe("pending_reconciliation");
    expect(calls).toHaveLength(1);
    expect(existsSync(parked)).toBe(true);
    expect(existsSync(old)).toBe(true);
    held.release();
  });

  test.skipIf(process.platform === "win32")("a folder sync that fails after the first move stops there", () => {
    const live = join(home, "live"), old = join(home, "old"), initial = record("activating", { from: { root: old, version: "1.0.0", identity: "old" }, to: { root: live, version: "2.0.0", identity: "new" } });
    const parked = join(home, ".ocx-failed-" + initial.attempt), held = lock();
    for (const [dir, version] of [[live, "2.0.0"], [old, "1.0.0"]] as const) { mkdirSync(dir); writeFileSync(join(dir, "package.json"), JSON.stringify({ version })); }
    publishActivationJournal({ home, record: initial, lock: held, scopeRoot: home });
    const journal = transitionActivationJournal({ home, expectedAttempt: initial.attempt, expectedRevision: 0, patch: { phase: "swapped" }, lock: held, scopeRoot: home });
    let moves = 0;
    const result = rollbackTwoAction({
      packageDir: live, parkedDir: parked, oldDir: old, journal, scopeRoot: home, journalHome: home, expectedRevision: 1, lock: held,
      inspect: path => ({ root: path, version: JSON.parse(readFileSync(join(path, "package.json"), "utf8")).version, identity: path === old ? "old" : "new" }),
      journalFs: { fsyncSync: (fd: number) => { if (moves > 0) throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); fsyncSync(fd); } },
      rename: (from, to) => { moves += 1; renameSync(from, to); },
    });
    expect(result).toMatchObject({ status: "pending_reconciliation", phase: "park" });
    expect([moves, existsSync(parked), existsSync(old)]).toEqual([1, true, true]);
    held.release();
  });

  test("refuses foreign-owned directories", () => {
    expect(() => assertTrustedDirectory(join(home, "missing"))).toThrow();
    if (typeof process.getuid === "function") {
      chmodSync(home, 0o777);
      expect(() => assertTrustedDirectory(home, { uid: process.getuid() + 1 })).toThrow(/foreign-owned|writable/);
      chmodSync(home, 0o700);
    }
    expect(assertTrustedDirectory(home)).toBe(home);
  });

  test("an install identity is the same text in every runtime that reads the journal", () => {
    // Node records it and Bun confirms it. Bun 1.2 cuts mtimeMs to whole milliseconds, and a double rounds large file numbers.
    utimesSync(home, 1_700_000_000, 1_700_000_000.1234567);
    const { dev, ino, mtimeNs } = statSync(home, { bigint: true });
    const identity = () => observedInstallIdentity(home, { readVersion: () => "2.0.0" }).identity;
    expect(identity()).toBe([dev, ino, mtimeNs].join(":"));
    // The later time of the folder and its manifest counts, so that writing over the files is noticed as well.
    const manifest = join(home, "package.json");
    writeFileSync(manifest, "{}");
    utimesSync(home, 1_700_000_000, 1_700_000_000.1234567);
    utimesSync(manifest, 1_600_000_000, 1_600_000_000);
    expect(identity()).toBe([dev, ino, mtimeNs].join(":"));
    utimesSync(manifest, 1_800_000_000, 1_800_000_000.1234567);
    const written = statSync(manifest, { bigint: true }).mtimeNs;
    expect(identity()).toBe([dev, ino, written].join(":"));
    const seen = spawnSync("node", ["--input-type=module", "-e", "import { observedInstallIdentity } from " + JSON.stringify(pathToFileURL(repoPath("src/update/lkg.mjs")).href)
      + "; process.stdout.write(observedInstallIdentity(process.argv[1]).identity);", home], { encoding: "utf8" });
    // The device number is not compared. Node on Windows says 0 where Bun knows the volume.
    expect(seen.stdout.split(":").slice(1), seen.stderr).toEqual([String(ino), String(written)]);
  });

  test("LKG identity ignores device-number drift across a reboot", () => {
    const observed = observedInstallIdentity(home, { readVersion: () => "2.0.0" });
    const [, ino, time] = observed.identity.split(":");
    expect(externalInstallDecision(observed, { ...observed, identity: `999:${ino}:${time}` }).cancelled).toBe(false);
    expect(externalInstallDecision(observed, { ...observed, identity: `999:0:${time}` }).cancelled).toBe(true);
  });
});
