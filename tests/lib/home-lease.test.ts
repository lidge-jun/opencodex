// Holds INV-WRITER-01 from structure/overview.md; keep the id here if this file is split or renamed.
/** One writer per OPENCODEX_HOME (U-20a): contention, recovery, epochs and CLI writes, with real processes. */
import { Database } from "bun:sqlite";
import { commitWhenUnlocked } from "../../src/codex/rotated-credential-commit";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { observeConfigGenerationAtPath } from "../../src/codex/generation";
import { loadConfig, mutatePersistedConfig, saveConfig } from "../../src/config";
import { ConfigMutationLockError } from "../../src/config/mutation-lock";
import { setPersistedConfigMutationBeforeCommitForTests } from "../../src/config/persisted-mutation";
import { CONFIG_UNINSTALL_MANIFEST, removeOwnedConfigState } from "../../src/lib/config-ownership";
import { selfHolderIdentity, startIdentityOf } from "../../src/lib/process-holder.mjs";
import { saveCredential } from "../../src/oauth/store";
import { listCredentialRecords } from "../../src/oauth/credential-protocol/wal";
import { writeStateManifest } from "../../src/state/manifest";
import { CodexCredentialGenerationConflictError, CodexCredentialRefreshLockTimeoutError, getCodexAccountCredential, getValidCodexToken, readCodexAccountRecord, saveCodexAccountCredential, saveCodexAccountCredentialIfGeneration } from "../../src/codex/account-store";
import { openResetCreditOperation } from "../../src/codex/reset-credit-operation-ledger";
import { mintSpendLedgerStorage, SpendLedgerOwnerError, spendLedgerOwnerSnapshot } from "../../src/lib/spend-ledger-owner";
import { createOwnedFileSpendJournal, resetSharedSpendLedgerForTest, setSpendJournalFaultForTests, sharedSpendLedger } from "../../src/lib/spend-reservation-ledger";
import { acquireHomeLease, assertWriterEpoch, HomeLeaseError, homeLeaseSnapshot, holdWriterEpoch, isWriterSuperseded, setCliHomeLeaseForTests } from "../../src/runtime/home-lease";
import { claimNextEpoch, fenceSignature, readFence } from "../../src/runtime/writer-epoch";
import { acquireSpendLedgerServerLifecycle } from "../../src/server/index/spend-ledger-lifecycle";
import { bindStoredCodexPoolRoutingForTests } from "../helpers/codex-pool-routing";
import { helperPath } from "../helpers/repo-root";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { INTERNAL_DEADLINE_MS, SPAWN_BUDGET_MS } from "../helpers/test-budget";

type Child = ReturnType<typeof Bun.spawn>;
let root = "";
let home = "";
let previousHome: string | undefined;
let sequence = 0;
const children = new Set<Child>();
const releases: Array<() => void> = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-home-lease-"));
  home = join(root, "state");
  previousHome = process.env.OPENCODEX_HOME;
  process.env.OPENCODEX_HOME = home;
  resetSharedSpendLedgerForTest();
  saveConfig({ port: 4001, defaultProvider: "openai", providers: {} });
});

afterEach(async () => {
  setCliHomeLeaseForTests(false);
  for (const release of releases.splice(0).reverse()) { try { release(); } catch { /* a case may have broken it */ } }
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
  }
  children.clear();
  resetSharedSpendLedgerForTest();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(root);
});

function spawnChild(mode: string, options: { hold?: boolean; port?: number; busySignal?: string } = {}) {
  const id = sequence++;
  const held = join(root, `held-${id}`);
  const release = join(root, `release-${id}`);
  const child = Bun.spawn([process.execPath, "--preload", helperPath("home-lease-busy-signal.ts"), helperPath("home-lease-child.ts")], {
    env: {
      ...process.env,
      OPENCODEX_HOME: home,
      OCX_HOME_LEASE_BUSY_SIGNAL: options.busySignal ?? "",
      OCX_HOME_LEASE_CHILD: JSON.stringify({ mode, held, port: options.port, ...(options.hold === false ? {} : { release }) }),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  children.add(child);
  return {
    child,
    letGo: () => writeFileSync(release, ""),
    async holding(): Promise<Record<string, number>> {
      const deadline = Date.now() + INTERNAL_DEADLINE_MS;
      while (!existsSync(held)) {
        if (child.exitCode !== null) throw new Error(`${mode} exited early: ${await new Response(child.stdout).text()}${await new Response(child.stderr).text()}`);
        if (Date.now() > deadline) throw new Error(`${mode} never took its lock`);
        await Bun.sleep(10);
      }
      return JSON.parse(readFileSync(held, "utf8"));
    },
    async result(): Promise<Record<string, unknown>> {
      const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      return JSON.parse(stdout.trim().split("\n").at(-1) || "{}");
    },
  };
}

function refusal(action: () => unknown): Error & { code?: string; cause?: unknown } {
  try { action(); } catch (error) { return error as Error; }
  throw new Error("expected a refusal");
}
function serverLease() {
  const lifecycle = acquireSpendLedgerServerLifecycle(home);
  releases.push(() => lifecycle.release());
  return lifecycle;
}
const descriptorPath = () => join(home, "home-lease.json");
const descriptor = () => JSON.parse(readFileSync(descriptorPath(), "utf8")) as Record<string, unknown>;
const storedPort = () => (JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { port: number }).port;
const setPort = (port: number) => mutatePersistedConfig(config => { config.port = port; return { changed: true, value: undefined }; });
function leaseRow(): { writer_epoch: number; holder: string | null } {
  const database = new Database(join(home, "home-lease.sqlite"));
  try { return database.query("SELECT writer_epoch, holder FROM home_lease").get() as { writer_epoch: number; holder: string | null }; }
  finally { database.close(); }
}
function setLeaseHolder(holder: Record<string, unknown>): void {
  const database = new Database(join(home, "home-lease.sqlite"));
  try { database.query("UPDATE home_lease SET holder = ?").run(JSON.stringify(holder)); } finally { database.close(); }
}
function raiseFence(epoch: number): void {
  const database = new Database(join(home, "config-mutation.sqlite"));
  try { database.query("UPDATE home_writer_epoch SET value = ?").run(epoch); } finally { database.close(); }
}

describe("server ownership", () => {
  test("the descriptor says who holds the lease, and a clean release removes it", () => {
    const lifecycle = acquireSpendLedgerServerLifecycle(home);
    const self = selfHolderIdentity();
    expect(descriptor()).toMatchObject({
      schema: 1, role: "server", engine: "ts", pid: process.pid, startId: self.startTime ?? null, writerEpoch: 1,
      buildSha: null, stateRead: { config: [1, 2], auth: [1, 1] },
    });
    expect(String(descriptor().homeId)).toMatch(/^[0-9a-f-]{36}$/);
    expect(homeLeaseSnapshot()).toEqual({ state: "held", writerEpoch: 1, engineSwitchBlocked: null });
    const { homeId } = descriptor();
    lifecycle.release();
    expect(existsSync(descriptorPath())).toBe(false);
    expect(leaseRow()).toEqual({ writer_epoch: 1, holder: null });
    serverLease();
    expect(descriptor()).toMatchObject({ homeId, writerEpoch: 2 });
  });

  test("the lease and the state manifest give a home one id, whichever is written first", () => {
    const manifestId = () => (JSON.parse(readFileSync(join(process.env.OPENCODEX_HOME!, "state-manifest.json"), "utf8")) as { homeId: string }).homeId;
    const first = acquireSpendLedgerServerLifecycle(home);
    writeStateManifest({ version: "1.0.0" });
    expect(manifestId()).toBe(String(descriptor().homeId));
    first.release();

    process.env.OPENCODEX_HOME = join(root, "older");
    writeStateManifest({ version: "1.0.0" });
    const lease = acquireHomeLease({ role: "server" });
    releases.push(() => lease.release());
    expect((JSON.parse(readFileSync(join(root, "older", "home-lease.json"), "utf8")) as { homeId: string }).homeId).toBe(manifestId());
  });

  test("a second server is refused at once, and succeeds after the first one stops", async () => {
    const first = spawnChild("server");
    await first.holding();
    const started = Date.now();
    expect(refusal(() => acquireSpendLedgerServerLifecycle(home)).code).toBe("HOME_LEASE_BUSY");
    expect(Date.now() - started).toBeLessThan(2_500);
    first.letGo();
    expect((await first.result()).status).toBe("acquired");
    serverLease();
    expect(descriptor().writerEpoch).toBe(2);
  }, SPAWN_BUDGET_MS);

  test("the lock decides whatever the descriptor says", async () => {
    const first = spawnChild("server");
    await first.holding();
    const original = readFileSync(descriptorPath(), "utf8");
    const dead = { ...JSON.parse(original), pid: 2_147_483_646 };
    for (const contents of ["{ torn", "", "null", JSON.stringify(dead), null]) {
      if (contents === null) rmSync(descriptorPath()); else writeFileSync(descriptorPath(), contents);
      expect(refusal(() => acquireHomeLease({ role: "server", waitMs: 60 })).code).toBe("HOME_LEASE_BUSY");
    }
    expect(spendLedgerOwnerSnapshot().ownership).toBe("unheld");
  }, SPAWN_BUDGET_MS);

  test("a holder of another engine is refused by the lock alone", async () => {
    const other = spawnChild("foreign-engine");
    await other.holding();
    expect(refusal(() => acquireHomeLease({ role: "server", waitMs: 60 })).code).toBe("HOME_LEASE_BUSY");
  }, SPAWN_BUDGET_MS);

  test("a running 2.100.38 server refuses this one, which gives the home lease back", async () => {
    const published = spawnChild("published-server");
    await published.holding();
    const error = refusal(() => acquireSpendLedgerServerLifecycle(home));
    expect(error).toBeInstanceOf(SpendLedgerOwnerError);
    expect(error.code).toBe("SPEND_LEDGER_OWNER_BUSY");
    expect(homeLeaseSnapshot().state).toBe("unheld");
    expect(existsSync(descriptorPath())).toBe(false);
    const other = spawnChild("cli", { hold: false });
    expect((await other.result()).status).toBe("acquired");
  }, SPAWN_BUDGET_MS);

  test("this server refuses a 2.100.38 one, and release frees both locks", async () => {
    const lifecycle = acquireSpendLedgerServerLifecycle(home);
    expect((await spawnChild("published-server", { hold: false }).result()).code).toBe("SQLITE_BUSY");
    lifecycle.release();
    expect((await spawnChild("published-server", { hold: false }).result()).status).toBe("acquired");
  }, SPAWN_BUDGET_MS);

  test("a file system that cannot lock starts with a warning and blocks an engine switch", async () => {
    const execute = Database.prototype.exec;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const exec = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string, ...rest: never[]) {
      if (/BEGIN (?:EXCLUSIVE|IMMEDIATE)/.test(sql)) throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR_LOCK" });
      return execute.call(this, sql, ...rest);
    });
    try {
      const lifecycle = acquireSpendLedgerServerLifecycle(home);
      expect(homeLeaseSnapshot()).toMatchObject({ state: "unsupported", engineSwitchBlocked: "home-lock-unsupported" });
      expect(descriptor()).toMatchObject({ role: "server", engineSwitchBlocked: "home-lock-unsupported" });
      expect(warn.mock.calls.flat().join("\n")).toContain("home-lock-unsupported");
      lifecycle.release();
    } finally {
      exec.mockRestore();
      warn.mockRestore();
    }
    // Any other failure still refuses the start.
    const broken = spyOn(Database.prototype, "exec").mockImplementation(() => { throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR_READ" }); });
    try { expect(refusal(() => acquireSpendLedgerServerLifecycle(home)).code).toBe("HOME_LEASE_UNAVAILABLE"); }
    finally { broken.mockRestore(); }
  });
});

describe("recovery", () => {
  test("a crash between the two locks leaves a home the next server can take", async () => {
    const crashed = spawnChild("crash-between-locks");
    const { epoch } = await crashed.holding();
    crashed.child.kill("SIGKILL");
    await crashed.child.exited;
    expect(leaseRow().holder).not.toBeNull();
    serverLease();
    expect(spendLedgerOwnerSnapshot().ownership).toBe("held");
    expect(descriptor()).toMatchObject({ pid: process.pid, writerEpoch: epoch! + 1 });
  }, SPAWN_BUDGET_MS);

  test("a crash after the fence moved but before the lease recorded it never reuses the epoch", async () => {
    acquireSpendLedgerServerLifecycle(home).release();
    const crashed = spawnChild("crash-mid-transition");
    const { next } = await crashed.holding();
    expect(next).toBe(2);
    crashed.child.kill("SIGKILL");
    await crashed.child.exited;
    expect(leaseRow().writer_epoch).toBe(1);
    serverLease();
    expect(descriptor().writerEpoch).toBe(3);
    expect(readFence(home)).toBe(3);
  }, SPAWN_BUDGET_MS);

  test("an epoch used without locks is not used again after a clean stop", async () => {
    const execute = Database.prototype.exec;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const exec = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string, ...rest: never[]) {
      if (sql.includes("BEGIN")) throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR_LOCK" });
      return execute.call(this, sql, ...rest);
    });
    try {
      for (const epoch of [1, 2]) {
        const lease = acquireHomeLease({ role: "server" });
        expect(lease.writerEpoch).toBe(epoch);
        lease.release();
        expect(descriptor()).toMatchObject({ writerEpoch: epoch, released: true });
      }
    } finally {
      exec.mockRestore();
      warn.mockRestore();
    }
    // This process still runs, but it gave the home up, so another one can take it.
    const next = spawnChild("server");
    expect((await next.holding()).epoch).toBe(3);
    expect(descriptor().released).toBeUndefined();
  }, SPAWN_BUDGET_MS);

  test("a start that can take no lock at all still counts an epoch only the fence recorded", async () => {
    acquireSpendLedgerServerLifecycle(home).release();
    for (const epoch of [2, 3]) {
      const crashed = spawnChild("crash-mid-transition");
      expect((await crashed.holding()).next).toBe(epoch);
      crashed.child.kill("SIGKILL");
      await crashed.child.exited;
    }
    expect(leaseRow().writer_epoch).toBe(1);
    const execute = Database.prototype.exec;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const exec = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string, ...rest: never[]) {
      if (sql.includes("BEGIN")) throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR_LOCK" });
      return execute.call(this, sql, ...rest);
    });
    try {
      const lease = acquireHomeLease({ role: "server" });
      releases.push(() => lease.release());
      expect(readFence(home)).toBe("unavailable");
      expect(lease.writerEpoch).toBe(4);
    } finally {
      exec.mockRestore();
      warn.mockRestore();
    }
    // The fence can be read again, and this server still owns the home.
    expect(assertWriterEpoch()).toBe(4);
  }, SPAWN_BUDGET_MS);

  test("a fence that was unreadable at a start without locks refuses writes until a restart", async () => {
    acquireSpendLedgerServerLifecycle(home).release();
    raiseFence(3);
    const fence = join(home, "config-mutation.sqlite");
    const intact = readFileSync(fence);
    writeFileSync(fence, Buffer.alloc(intact.length));
    const execute = Database.prototype.exec;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const exec = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string, ...rest: never[]) {
      if (sql.includes("BEGIN")) throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR_LOCK" });
      return execute.call(this, sql, ...rest);
    });
    let lease: ReturnType<typeof acquireHomeLease>;
    // The server starts: without locks nothing can repair the file, so a refusal here would be permanent.
    try { lease = acquireHomeLease({ role: "server" }); }
    finally { exec.mockRestore(); warn.mockRestore(); }
    expect(lease.writerEpoch).toBe(2);

    // Locks work again and SQLite has rolled the file back to its published epoch.
    writeFileSync(fence, intact);
    expect(isWriterSuperseded(refusal(() => assertWriterEpoch()))).toBe(true);
    expect(await saveCredential("xai", { access: "late", refresh: "late", expires: 1 }).then(() => "written", error => error.code)).toBe("HOME_LEASE_STALE_EPOCH");
    expect(existsSync(join(home, "auth.json"))).toBe(false);
    lease.release();

    const restarted = acquireHomeLease({ role: "server" });
    releases.push(() => restarted.release());
    expect(restarted.writerEpoch).toBe(4);
    expect(assertWriterEpoch()).toBe(4);
  });

  test("a reused PID does not block a start, but the same process still running does", async () => {
    acquireSpendLedgerServerLifecycle(home).release();
    const bystander = spawnChild("published-server");
    await bystander.holding();
    const pid = bystander.child.pid;
    const startId = startIdentityOf(pid);
    const scope = selfHolderIdentity().ownerScope;
    if (!startId) throw new Error("this platform must be able to read a start identity");
    const holder = { role: "server", engine: "ts", pid, startId, bootId: null, ownerScope: scope };
    setLeaseHolder(holder);
    expect(refusal(() => acquireHomeLease({ role: "server", waitMs: 60 })).code).toBe("HOME_LEASE_HOLDER_RUNNING");
    expect(leaseRow().writer_epoch).toBe(1);
    setLeaseHolder({ ...holder, startId: startIdentityOf(process.pid) });
    const lease = acquireHomeLease({ role: "server", waitMs: 60 });
    releases.push(() => lease.release());
    expect(lease.writerEpoch).toBe(2);
  }, SPAWN_BUDGET_MS);

  test("a server that started without locks still counts once locks work", async () => {
    const other = spawnChild("published-server");
    await other.holding();
    const self = selfHolderIdentity();
    const claim = {
      schema: 1, homeId: "unlocked-home", role: "server", engine: "ts", version: "1", buildSha: null, bootId: null, pid: other.child.pid,
      startId: startIdentityOf(other.child.pid), ownerScope: self.ownerScope, writerEpoch: 7, stateRead: {}, engineSwitchBlocked: "home-lock-unsupported",
    };
    writeFileSync(descriptorPath(), JSON.stringify(claim));
    expect(refusal(() => acquireHomeLease({ role: "server", waitMs: 60 })).code).toBe("HOME_LEASE_HOLDER_RUNNING");
    writeFileSync(descriptorPath(), JSON.stringify({ ...claim, startId: self.startTime }));
    const lease = acquireHomeLease({ role: "server", waitMs: 60 });
    releases.push(() => lease.release());
    expect(lease.writerEpoch).toBe(8);
    expect(descriptor().homeId).toBe("unlocked-home");
  }, SPAWN_BUDGET_MS);

  test("a home whose file system stops locking keeps its id and epoch, and can still write", () => {
    serverLease().release();
    const locked = serverLease();
    const { homeId } = descriptor();
    locked.release();
    expect(existsSync(descriptorPath())).toBe(false);
    const execute = Database.prototype.exec;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const exec = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string, ...rest: never[]) {
      if (/BEGIN (?:EXCLUSIVE|IMMEDIATE)/.test(sql)) throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR_LOCK" });
      return execute.call(this, sql, ...rest);
    });
    try {
      const lease = acquireHomeLease({ role: "server" });
      releases.push(() => lease.release());
      expect(lease.lockUnsupported).toBe(true);
      expect(descriptor()).toMatchObject({ homeId, writerEpoch: 3 });
      expect(assertWriterEpoch()).toBe(3);
    } finally {
      exec.mockRestore();
      warn.mockRestore();
    }
  });

  test("a holder in another PID space does not block a start", () => {
    acquireSpendLedgerServerLifecycle(home).release();
    setLeaseHolder({ role: "server", engine: "ts", pid: process.ppid, startId: startIdentityOf(process.ppid) ?? null, bootId: null, ownerScope: { host: "elsewhere" } });
    const lease = acquireHomeLease({ role: "server", waitMs: 60 });
    releases.push(() => lease.release());
    expect(lease.writerEpoch).toBe(2);
  });
});

describe("writer epoch", () => {
  test("a published successor refuses config and spend writes before anything changes", () => {
    serverLease();
    const ledger = sharedSpendLedger();
    expect(setPort(4002).status).toBe("committed");
    raiseFence(2);
    const error = refusal(() => setPort(4003));
    expect(error).toBeInstanceOf(ConfigMutationLockError);
    expect((error.cause as HomeLeaseError).code).toBe("HOME_LEASE_STALE_EPOCH");
    expect(storedPort()).toBe(4002);
    expect(refusal(() => assertWriterEpoch()).code).toBe("HOME_LEASE_STALE_EPOCH");
    expect(refusal(() => ledger.reserve({ sendId: "s", scopes: { rootId: "r" }, inputTokens: 1, outputCeilingTokens: 1 }))).toBeInstanceOf(SpendLedgerOwnerError);
    expect(homeLeaseSnapshot().state).toBe("lost");
  });

  test("a takeover in the middle of a write stops it before the file is replaced", () => {
    serverLease();
    setPersistedConfigMutationBeforeCommitForTests(() => {
      writeFileSync(descriptorPath(), JSON.stringify({ ...descriptor(), engine: "rust", pid: process.pid + 1, writerEpoch: 9 }));
    });
    try { expect(() => setPort(4004)).toThrow("took over this OpenCodex home"); }
    finally { setPersistedConfigMutationBeforeCommitForTests(null); }
    expect(storedPort()).toBe(4001);
  });

  test("a takeover that published its epoch and then died is seen without any descriptor change", async () => {
    serverLease();
    // Let the files settle, so the check that follows is one the lease may remember.
    await Bun.sleep(1_100);
    expect(assertWriterEpoch()).toBe(1);
    const before = readFileSync(descriptorPath(), "utf8");
    raiseFence(2);
    expect(await saveCredential("xai", { access: "late", refresh: "late", expires: 1 }).then(() => "written", error => error.code)).toBe("HOME_LEASE_STALE_EPOCH");
    expect(existsSync(join(home, "auth.json"))).toBe(false);
    expect(readFileSync(descriptorPath(), "utf8")).toBe(before);
  });

  test("an epoch committed to a write-ahead log is seen although the database file did not change", async () => {
    serverLease();
    const writer = new Database(join(home, "config-mutation.sqlite"));
    releases.push(() => writer.close());
    // Two changes within one timestamp step look alike, so a fresh change is never remembered.
    writer.query("UPDATE home_writer_epoch SET value = 1").run();
    expect(fenceSignature(home)).toBeNull();
    writer.exec("PRAGMA journal_mode = WAL");
    writer.query("UPDATE home_writer_epoch SET value = 1").run();
    await Bun.sleep(1_100);
    expect(assertWriterEpoch()).toBe(1);
    writer.query("UPDATE home_writer_epoch SET value = 2").run();
    expect(refusal(() => assertWriterEpoch()).code).toBe("HOME_LEASE_STALE_EPOCH");
  });

  test("a write-ahead log does not let a takeover pass a held check", () => {
    serverLease();
    const other = new Database(join(home, "config-mutation.sqlite"));
    other.exec("PRAGMA journal_mode = WAL");
    other.close();
    const release = holdWriterEpoch();
    expect(claimNextEpoch(home, 1, 50)).toBe("busy");
    release();
    expect(claimNextEpoch(home, 1, 50)).toBe(2);
  });

  test("a reset credit reservation is refused when the home was taken over just before its transaction", () => {
    serverLease();
    const identity = (accountId: string) => ({ accountId, credentialGeneration: 1, exhaustionGeneration: 1 });
    const reservations = () => {
      const database = new Database(join(home, "config-mutation.sqlite"));
      try { return (database.query("SELECT count(*) AS count FROM reset_credit_operations").get() as { count: number }).count; }
      finally { database.close(); }
    };
    openResetCreditOperation(identity("pool-a"));
    expect(reservations()).toBe(1);
    const execute = Database.prototype.exec;
    const exec = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string, ...rest: never[]) {
      if (sql.includes("trusted_schema = OFF")) { exec.mockRestore(); raiseFence(2); }
      return execute.call(this, sql, ...rest);
    });
    try { expect(openResetCreditOperation(identity("pool-b"))).toEqual({ kind: "unavailable" }); }
    finally { exec.mockRestore(); }
    expect(reservations()).toBe(1);
  });

  test("a new home records its first epoch, so a lost lock file does not repeat it", () => {
    const fresh = join(root, "fresh");
    process.env.OPENCODEX_HOME = fresh;
    const lease = acquireHomeLease({ role: "server" });
    expect(lease.writerEpoch).toBe(1);
    lease.release();
    expect(readFence(fresh)).toBe(1);
    // Codex writes accept a ready generation and refuse a database that has none.
    expect(observeConfigGenerationAtPath(join(fresh, "config-mutation.sqlite"))).toEqual({ kind: "ready", generation: { value: 0 } });
    rmSync(join(fresh, "home-lease.sqlite"));
    const next = acquireHomeLease({ role: "server" });
    releases.push(() => next.release());
    expect(next.writerEpoch).toBe(2);
  });

  test("a rotated token retry refuses a nonbusy fence open failure and can save after repair", async () => {
    const credential = (refreshToken: string) => ({ accessToken: "access", refreshToken, expiresAt: Date.now() + 3_600_000, chatgptAccountId: "account" });
    saveCodexAccountCredential("pool-1", credential("first"));
    const { generation } = readCodexAccountRecord("pool-1")!;
    serverLease();
    const store = join(home, "codex-accounts.json");
    const original = readFileSync(store);
    const path = join(home, "config-mutation.sqlite");
    const rotated = credential("second");
    const save = () => saveCodexAccountCredentialIfGeneration("pool-1", generation, rotated);
    let attempts = 0;
    const commit = () => commitWhenUnlocked(() => {
      if (++attempts === 1) throw new CodexCredentialRefreshLockTimeoutError();
      if (attempts > 3) throw new Error("unavailable fence was retried as contention");
      return save();
    }, error => error instanceof CodexCredentialRefreshLockTimeoutError, () => {});
    renameSync(path, path + ".saved");
    mkdirSync(path); // SQLite must open an existing directory as a file.
    try {
      const error = await commit().then(() => null, error => error);
      expect(error).toMatchObject({ cause: { code: "HOME_LEASE_UNAVAILABLE" } });
      expect(attempts).toBe(2);
      expect(readFileSync(store)).toEqual(original);
    } finally {
      rmSync(path, { recursive: true });
      renameSync(path + ".saved", path);
    }
    await commit();
    expect(getCodexAccountCredential("pool-1")?.refreshToken).toBe("second");
  });

  test("spend replacement refuses a nonbusy fence open failure immediately before rename", () => {
    serverLease();
    const journal = createOwnedFileSpendJournal(mintSpendLedgerStorage("spend-ledger.jsonl"));
    journal.append("original");
    const fence = join(home, "config-mutation.sqlite");
    setSpendJournalFaultForTests(step => {
      if (step !== "rename") return;
      rmSync(fence);
      mkdirSync(fence);
    });
    try {
      expect(refusal(() => journal.rewrite!(["replacement"]))).toMatchObject({ cause: { code: "HOME_LEASE_UNAVAILABLE" } });
      expect(readFileSync(join(home, "spend-ledger.jsonl"), "utf8")).toBe("original\n");
    } finally { setSpendJournalFaultForTests(null); }
  });

  test("NOTADB still permits auth saves and spend replacement under the lease", async () => {
    writeFileSync(join(home, "config-mutation.sqlite"), "not a database, only some text");
    serverLease();
    await saveCredential("xai", { access: "legacy-access", refresh: "first", expires: 1 });
    expect(readFileSync(join(home, "auth.json"), "utf8")).toContain("legacy-access");
    const journal = createOwnedFileSpendJournal(mintSpendLedgerStorage("spend-ledger.jsonl"));
    journal.append("original");
    journal.rewrite!(["replacement"]);
    expect(readFileSync(join(home, "spend-ledger.jsonl"), "utf8")).toBe("replacement\n");
  });

  test("auth rename refuses a fence read error after the initial authority check", async () => {
    serverLease();
    let reads = 0;
    const execute = Database.prototype.exec;
    const exec = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string, ...rest: never[]) {
      if (sql.endsWith("; BEGIN") && ++reads === 2) throw Object.assign(new Error("read failed"), { code: "SQLITE_IOERR_READ" });
      return execute.call(this, sql, ...rest);
    });
    try {
      await expect(saveCredential("xai", { access: "first", refresh: "first", expires: 1 })).rejects.toMatchObject({ code: "HOME_LEASE_UNAVAILABLE" });
      expect(reads).toBe(2);
      expect(existsSync(join(home, "auth.json"))).toBe(false);
    } finally { exec.mockRestore(); }
  });

  for (const source of ["fence", "row", "NOTADB", "unsupported"]) {
    test(`lease claim refuses a successor above the maximum epoch from ${source}`, () => {
      serverLease().release();
      const max = 2 ** 48 - 1;
      if (source === "fence") raiseFence(max);
      else {
        const db = new Database(join(home, "home-lease.sqlite"));
        try { db.query("UPDATE home_lease SET writer_epoch = ?").run(max); } finally { db.close(); }
      }
      if (source === "NOTADB") writeFileSync(join(home, "config-mutation.sqlite"), "not a database, only some text");
      const execute = Database.prototype.exec;
      const exec = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string, ...rest: never[]) {
        if (source === "unsupported" && sql.includes("BEGIN EXCLUSIVE")) throw Object.assign(new Error("lock unsupported"), { code: "SQLITE_IOERR_LOCK" });
        return execute.call(this, sql, ...rest);
      });
      try {
        expect(refusal(() => {
          const lease = acquireHomeLease({ role: "server" });
          releases.push(() => lease.release());
        }).code).toBe("HOME_LEASE_UNAVAILABLE");
      } finally { exec.mockRestore(); }
      expect(existsSync(descriptorPath())).toBe(false);
      expect(leaseRow().writer_epoch).toBe(source === "fence" ? 1 : max);
      expect(readFence(home)).toBe(source === "NOTADB" ? null : source === "fence" ? max : 1);
    });
  }

  test("a takeover during spend journal compaction keeps the new owner's journal", () => {
    serverLease();
    const journal = createOwnedFileSpendJournal(mintSpendLedgerStorage("spend-ledger.jsonl"));
    journal.append("old");
    const path = join(home, "spend-ledger.jsonl");
    setSpendJournalFaultForTests(step => { if (step === "rename") { raiseFence(2); writeFileSync(path, "new owner\n"); } });
    try { expect(refusal(() => journal.rewrite!(["stale"]))).toBeInstanceOf(SpendLedgerOwnerError); }
    finally { setSpendJournalFaultForTests(null); }
    expect(readFileSync(path, "utf8")).toBe("new owner\n");
    expect(readdirSync(home).filter(name => name.includes("compact"))).toEqual([]);
  });

  test("a start that cannot publish its epoch fails and gives the lock back", () => {
    acquireHomeLease({ role: "server" }).release();
    raiseFence(10);
    rmSync(join(home, "home-lease.sqlite"));
    const execute = Database.prototype.exec;
    const exec = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string, ...rest: never[]) {
      if (sql === "COMMIT") throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR_FSYNC" });
      return execute.call(this, sql, ...rest);
    });
    try { expect(refusal(() => acquireHomeLease({ role: "server" })).code).toBe("HOME_LEASE_UNAVAILABLE"); }
    finally { exec.mockRestore(); }
    expect(readFence(home)).toBe(10);
    const lease = acquireHomeLease({ role: "server", waitMs: 60 });
    releases.push(() => lease.release());
    expect(lease.writerEpoch).toBe(11);
    expect(setPort(4060).status).toBe("committed");
  });

  test("a damaged config mutation database does not stop a server from starting", () => {
    writeFileSync(join(home, "config-mutation.sqlite"), "this is not a database, only text of some length");
    serverLease();
    expect(homeLeaseSnapshot().state).toBe("held");
    expect(assertWriterEpoch()).toBe(1);
    expect(() => setPort(4061)).toThrow(ConfigMutationLockError);
  });

  test("no takeover can publish its epoch between the last check and the rename", () => {
    serverLease();
    const release = holdWriterEpoch();
    expect(claimNextEpoch(home, 1, 50)).toBe("busy");
    release();
    expect(claimNextEpoch(home, 1, 50)).toBe(2);
    expect(refusal(() => holdWriterEpoch()).code).toBe("HOME_LEASE_STALE_EPOCH");
  });

  test("a rotated Codex token stays in its record when the home was taken over", async () => {
    saveCodexAccountCredential("pool-1", { accessToken: "access", refreshToken: "first", expiresAt: 1, chatgptAccountId: "account" });
    bindStoredCodexPoolRoutingForTests();
    serverLease();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      raiseFence(2);
      return Response.json({ access_token: "new-access", refresh_token: "second", expires_in: 3600 });
    }) as unknown as typeof fetch;
    // Contention is retried without end, so a permanent refusal must not look like it.
    try { await expect(getValidCodexToken("pool-1")).rejects.toBeInstanceOf(CodexCredentialGenerationConflictError); }
    finally { globalThis.fetch = originalFetch; }
    expect(getCodexAccountCredential("pool-1")?.refreshToken).toBe("first");
    // The process that owns the home now finds the new token here.
    expect(listCredentialRecords()).toMatchObject([{ kind: "record", record: { state: "rotated", next: { refresh: "second" } } }]);
  });

  test("a takeover while codex-accounts.json is being written stops it before the file is replaced", () => {
    const credential = (refreshToken: string) => ({ accessToken: "access", refreshToken, expiresAt: Date.now() + 3_600_000, chatgptAccountId: "account" });
    saveCodexAccountCredential("pool-1", credential("first"));
    serverLease();
    const taken = JSON.stringify({ ...descriptor(), engine: "rust", pid: process.pid + 1, writerEpoch: 9 });
    const write = JSON.stringify;
    const stringify = spyOn(JSON, "stringify").mockImplementation(((value: unknown, ...rest: never[]) => {
      const text = write(value, ...rest);
      if (text?.includes("pool-1") && text.includes("second")) { stringify.mockRestore(); writeFileSync(descriptorPath(), taken); }
      return text;
    }) as typeof JSON.stringify);
    try { expect(isWriterSuperseded(refusal(() => saveCodexAccountCredential("pool-1", credential("second"))))).toBe(true); }
    finally { stringify.mockRestore(); }
    expect(getCodexAccountCredential("pool-1")?.refreshToken).toBe("first");
  });

  test("a takeover while auth.json is being written stops it before the file is replaced", async () => {
    serverLease();
    await saveCredential("xai", { access: "first", refresh: "first", expires: 1 });
    const stored = readFileSync(join(home, "auth.json"), "utf8");
    const write = JSON.stringify;
    // Serializing the store is the last step between the first check and the write.
    const stringify = spyOn(JSON, "stringify").mockImplementation(((value: Record<string, unknown>, ...rest: never[]) => {
      const text = write(value, ...rest);
      if (value && typeof value === "object" && "xai" in value && text.includes("second")) { stringify.mockRestore(); raiseFence(2); }
      return text;
    }) as typeof JSON.stringify);
    try {
      expect(await saveCredential("xai", { access: "second", refresh: "second", expires: 1 }).then(() => "written", error => error.code)).toBe("HOME_LEASE_STALE_EPOCH");
    } finally { stringify.mockRestore(); }
    expect(readFileSync(join(home, "auth.json"), "utf8")).toBe(stored);
  });

  test("a damaged or hand-edited descriptor does not stop the real holder", () => {
    serverLease();
    const original = descriptor();
    let port = 4100;
    for (const contents of ["{ torn", JSON.stringify({ ...original, writerEpoch: 99 }), JSON.stringify({ ...original, pid: 1, writerEpoch: 1 }), null]) {
      if (contents === null) rmSync(descriptorPath()); else writeFileSync(descriptorPath(), contents);
      expect(setPort(++port).status).toBe("committed");
      expect(storedPort()).toBe(port);
      expect(assertWriterEpoch()).toBe(1);
    }
  });

  // Deleting an open database needs POSIX; it stands in for a file system that dropped the locks.
  test.skipIf(process.platform === "win32")("a server that slept through a takeover cannot write when it wakes", async () => {
    const sleeper = spawnChild("sleeper");
    const { epoch } = await sleeper.holding();
    sleeper.child.kill("SIGSTOP");
    for (const name of ["home-lease.sqlite", "spend-ledger-owner.sqlite"]) rmSync(join(home, name));
    serverLease();
    expect(descriptor().writerEpoch).toBe(epoch! + 1);
    const journal = readFileSync(join(home, "spend-ledger.jsonl"), "utf8").length;
    sleeper.letGo();
    sleeper.child.kill("SIGCONT");
    expect(await sleeper.result()).toEqual({
      config: "HOME_LEASE_STALE_EPOCH", spend: "HOME_LEASE_STALE_EPOCH", auth: "HOME_LEASE_STALE_EPOCH",
    });
    expect(storedPort()).toBe(4001);
    expect(existsSync(join(home, "auth.json"))).toBe(false);
    expect(readFileSync(join(home, "spend-ledger.jsonl"), "utf8").length).toBe(journal);
    // The late process also leaves the new owner's descriptor and record alone.
    expect(descriptor()).toMatchObject({ pid: process.pid, writerEpoch: epoch! + 1 });
    expect(setPort(4005).status).toBe("committed");
  }, SPAWN_BUDGET_MS);
});

describe("CLI writes", () => {
  test("an offline write holds the lease only for that write", () => {
    setCliHomeLeaseForTests(true);
    let during: Record<string, unknown> | undefined;
    mutatePersistedConfig(config => { during = descriptor(); config.port = 4010; return { changed: true, value: undefined }; });
    expect(during).toMatchObject({ role: "cli", engine: "ts", pid: process.pid });
    expect(storedPort()).toBe(4010);
    expect(existsSync(descriptorPath())).toBe(false);
    expect(leaseRow().holder).toBeNull();
    // The server that starts next is a new writer.
    const epoch = leaseRow().writer_epoch;
    serverLease();
    expect(descriptor().writerEpoch).toBe(epoch + 1);
  });

  test("a write beside a running server of this engine joins it and leaves its epoch alone", async () => {
    serverLease();
    expect((await spawnChild("cli-write", { hold: false, port: 4020 }).result()).status).toBe("written");
    expect(storedPort()).toBe(4020);
    expect(descriptor()).toMatchObject({ role: "server", pid: process.pid, writerEpoch: 1 });
    expect(setPort(4021).status).toBe("committed");
  }, SPAWN_BUDGET_MS);

  test("a write is refused while another engine's server holds the home", async () => {
    const other = spawnChild("foreign-engine");
    await other.holding();
    setCliHomeLeaseForTests(true);
    const error = refusal(() => setPort(4030));
    expect(error.message).toContain("another engine");
    expect(storedPort()).toBe(4001);
    expect(descriptor().engine).toBe("rust");
  }, SPAWN_BUDGET_MS);

  test("a write waits for another command, and never joins one", async () => {
    const other = spawnChild("cli");
    await other.holding();
    const busySignal = join(root, "busy");
    const writer = spawnChild("cli-write", { hold: false, port: 4040, busySignal });
    const deadline = Date.now() + INTERNAL_DEADLINE_MS;
    while (!existsSync(busySignal) && Date.now() < deadline) await Bun.sleep(10);
    expect(existsSync(busySignal)).toBe(true);
    expect(storedPort()).toBe(4001);
    other.letGo();
    expect((await writer.result()).status).toBe("written");
    expect(storedPort()).toBe(4040);
  }, SPAWN_BUDGET_MS);

  test("a process that did not enter through the CLI writes as before", () => {
    expect(setPort(4050).status).toBe("committed");
    expect(existsSync(join(home, "home-lease.sqlite"))).toBe(false);
    expect(assertWriterEpoch()).toBeNull();
  });
});

test("uninstall removes the lease files", () => {
  const fresh = join(root, "fresh");
  process.env.OPENCODEX_HOME = fresh;
  mkdirSync(fresh, { recursive: true });
  acquireSpendLedgerServerLifecycle(fresh).release();
  expect(JSON.parse(readFileSync(join(fresh, CONFIG_UNINSTALL_MANIFEST), "utf8")).paths).toEqual(
    expect.arrayContaining(["home-lease.sqlite", "home-lease.sqlite-journal", "home-lease.json", "home-lease.json.tmp"]));
  expect(removeOwnedConfigState(fresh).status).toBe("removed");
  expect(existsSync(fresh)).toBe(false);
});

test("loading the config takes no lease", () => {
  setCliHomeLeaseForTests(true);
  loadConfig();
  expect(existsSync(join(home, "home-lease.sqlite"))).toBe(false);
});
