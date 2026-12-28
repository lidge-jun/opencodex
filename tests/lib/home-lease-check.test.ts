/** A check excludes other writers of the home like a write does, and leaves the lease unclaimed. */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mutatePersistedConfig, saveConfig } from "../../src/config";
import { ConfigMutationLockError, withConfigMutationCheckSync, withConfigMutationLockSync } from "../../src/config/mutation-lock";
import { selfHolderIdentity, startIdentityOf } from "../../src/lib/process-holder.mjs";
import { resetSharedSpendLedgerForTest } from "../../src/lib/spend-reservation-ledger";
import {
  acquireHomeLease, assertWriterEpoch, holdWriterEpoch, setCliHomeLeaseForTests, withHomePublicationAuthority, withHomeWriteAuthority,
} from "../../src/runtime/home-lease";
import { observeHolder, readHomeLeaseDescriptor } from "../../src/runtime/home-lease-descriptor";
import { holdFence, readFence } from "../../src/runtime/writer-epoch";
import { helperPath } from "../helpers/repo-root";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { INTERNAL_DEADLINE_MS, SPAWN_BUDGET_MS } from "../helpers/test-budget";

let root = "";
let home = "";
let previousHome: string | undefined;
let sequence = 0;
const children = new Set<ReturnType<typeof Bun.spawn>>();
const releases: Array<() => void> = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-home-check-"));
  home = join(root, "state");
  previousHome = process.env.OPENCODEX_HOME;
  process.env.OPENCODEX_HOME = home;
  resetSharedSpendLedgerForTest();
  saveConfig({ port: 4001, defaultProvider: "openai", providers: {} });
  setCliHomeLeaseForTests(true);
});

afterEach(async () => {
  setCliHomeLeaseForTests(false);
  for (const release of releases.splice(0).reverse()) release();
  for (const child of children) {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
  }
  children.clear();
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
      ...process.env, OPENCODEX_HOME: home, OCX_HOME_LEASE_BUSY_SIGNAL: options.busySignal ?? "",
      OCX_HOME_LEASE_CHILD: JSON.stringify({ mode, held, port: options.port, ...(options.hold === false ? {} : { release }) }),
    },
    stdout: "pipe", stderr: "pipe",
  });
  children.add(child);
  return {
    child,
    letGo: () => writeFileSync(release, ""),
    ended: () => existsSync(`${release}.ended`),
    holdingSync() {
      const deadline = Date.now() + INTERNAL_DEADLINE_MS;
      while (!existsSync(held) && Date.now() < deadline) Bun.sleepSync(10);
      expect(existsSync(held)).toBe(true);
    },
    async holding() {
      const deadline = Date.now() + INTERNAL_DEADLINE_MS;
      while (!existsSync(held)) {
        if (child.exitCode !== null || Date.now() > deadline) throw new Error(`${mode} never took its lock`);
        await Bun.sleep(10);
      }
    },
    async result(): Promise<Record<string, unknown>> {
      const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      return JSON.parse(stdout.trim().split("\n").at(-1) || "{}");
    },
  };
}

function refusal(action: () => unknown): Error & { cause?: { code?: unknown } } {
  try { action(); } catch (error) { return error as Error & { cause?: { code?: unknown } }; }
  throw new Error("expected a refusal");
}
/** Run `action` with a clock that only the lease's own pauses move, so a five second wait takes no time. */
function withoutWaiting<T>(action: () => T, onPause: (pauses: number) => void = () => {}): { value: T; waitedMs: number } {
  const start = Date.now();
  let waitedMs = 0;
  let pauses = 0;
  const now = spyOn(Date, "now").mockImplementation(() => start + waitedMs);
  const sleep = spyOn(Bun, "sleepSync").mockImplementation(ms => { waitedMs += ms; onPause(++pauses); });
  try { return { value: action(), waitedMs }; }
  finally { now.mockRestore(); sleep.mockRestore(); }
}
const setPort = (port: number) => mutatePersistedConfig(config => { config.port = port; return { changed: true, value: undefined }; });
const storedPort = () => (JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { port: number }).port;
const descriptorPath = () => join(home, "home-lease.json");
const credentialPath = () => join(home, "auth.json");
function setLeaseHolder(holder: Record<string, unknown>): void {
  const database = new Database(join(home, "home-lease.sqlite"));
  try { database.query("UPDATE home_lease SET holder = ?").run(JSON.stringify(holder)); } finally { database.close(); }
}
/** What a killed server leaves when nobody here can tell whether it still runs. */
function leaveUnknownServer(engine: string): void {
  setPort(4005);
  const holder = { role: "server", engine, pid: process.pid, startId: null, bootId: null, ownerScope: null };
  setLeaseHolder(holder);
  writeFileSync(descriptorPath(), JSON.stringify({ ...holder, schema: 1, homeId: "crashed-home", version: "1", buildSha: null, writerEpoch: readFence(home), stateRead: {} }));
  expect(observeHolder(readHomeLeaseDescriptor(home)!)).toBe("unknown");
}
/** Lock the home as another process would. An owner locks EXCLUSIVE and a check IMMEDIATE. */
function lockHome(mode: "EXCLUSIVE" | "IMMEDIATE"): () => void {
  const lock = new Database(join(home, "home-lease.sqlite"));
  lock.exec(`BEGIN ${mode}`);
  // Closing ends the transaction, and closing twice is harmless.
  const release = () => lock.close();
  releases.push(release);
  return release;
}

describe("a check of a free home", () => {
  test("commits nothing, so repeating it costs no synced write", () => {
    setPort(4002);
    const files = ["home-lease.sqlite", "config-mutation.sqlite"].map(name => join(home, name));
    const before = files.map(path => readFileSync(path).toString("base64"));
    const commits: string[] = [];
    const execute = Database.prototype.exec;
    const exec = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string, ...rest: never[]) {
      if (/COMMIT/.test(sql)) commits.push(sql);
      return execute.call(this, sql, ...rest);
    });
    try {
      for (let index = 0; index < 5; index += 1) {
        expect(withConfigMutationCheckSync(() => { expect(existsSync(descriptorPath())).toBe(false); return storedPort(); })).toBe(4002);
      }
      expect(commits).toEqual([]);
      expect(files.map(path => readFileSync(path).toString("base64"))).toEqual(before);
      // The same count of writes claims the home each time. This proves that the spy sees a commit.
      setPort(4003);
      expect(commits.length).toBeGreaterThan(0);
      expect(readFence(home)).toBe(2);
    } finally { exec.mockRestore(); }
  });

  test("works on a home that nobody has claimed yet", () => {
    expect(existsSync(join(home, "home-lease.sqlite"))).toBe(false);
    expect(withConfigMutationCheckSync(() => "checked")).toBe("checked");
    setPort(4004);
    expect(readFence(home)).toBe(1);
  });

  test("keeps another command's write out until it ends", async () => {
    const busySignal = join(root, "busy");
    let writer: ReturnType<typeof spawnChild> | undefined;
    withConfigMutationCheckSync(() => {
      writer = spawnChild("cli-write", { hold: false, port: 4010, busySignal });
      const deadline = Date.now() + INTERNAL_DEADLINE_MS;
      while (!existsSync(busySignal) && Date.now() < deadline) Bun.sleepSync(10);
      expect(existsSync(busySignal)).toBe(true);
      expect(storedPort()).toBe(4001);
    });
    expect((await writer!.result()).status).toBe("written");
    expect(storedPort()).toBe(4010);
  }, SPAWN_BUDGET_MS);

  test("refuses a write made under it, and releases the home when it throws", () => {
    expect(refusal(() => withConfigMutationCheckSync(() => setPort(4020))).message).toContain("must not run inside");
    expect(refusal(() => withConfigMutationCheckSync(() => assertWriterEpoch())).message).toContain("may not write");
    expect(refusal(() => withConfigMutationCheckSync(() => holdWriterEpoch())).message).toContain("may not write");
    expect(storedPort()).toBe(4001);
    expect(setPort(4021).status).toBe("committed");
  });

  for (const [mode, engine, journal] of [
    ["cli-credential", "ts", "delete"], ["cli-write", "ts", "delete"], ["cli-credential", "rust", "delete"],
    ["cli-credential", "ts", "wal"], ["cli-credential", "rust", "wal"],
  ] as const) {
    test(`makes a ${mode} wait although a crashed ${engine} server left its descriptor beside a ${journal} lock file`, async () => {
      leaveUnknownServer(engine);
      const lockFile = new Database(join(home, "home-lease.sqlite"));
      try { lockFile.query(`PRAGMA journal_mode = ${journal}`).get(); } finally { lockFile.close(); }
      const left = readFileSync(descriptorPath(), "utf8");
      const busySignal = join(root, "busy");
      let writer: ReturnType<typeof spawnChild> | undefined;
      withConfigMutationCheckSync(() => {
        writer = spawnChild(mode, { hold: false, port: 4011, busySignal });
        const deadline = Date.now() + INTERNAL_DEADLINE_MS;
        while (!existsSync(busySignal) && !existsSync(credentialPath()) && Date.now() < deadline) Bun.sleepSync(10);
        expect(existsSync(credentialPath())).toBe(false);
        expect(existsSync(busySignal)).toBe(true);
        expect(storedPort()).toBe(4005);
        expect(readFence(home)).toBe(1);
        expect(readFileSync(descriptorPath(), "utf8")).toBe(left);
      });
      expect((await writer!.result()).status).toBe("written");
      // The write claimed the free home instead of using the crashed server's epoch.
      expect(readFence(home)).toBe(2);
      expect(existsSync(descriptorPath())).toBe(false);
      expect(mode === "cli-write" ? storedPort() === 4011 : existsSync(credentialPath())).toBe(true);
    }, SPAWN_BUDGET_MS);
  }

  test("joins the write that already holds the lock", () => {
    withConfigMutationLockSync(() => {
      expect(withConfigMutationCheckSync(() => storedPort())).toBe(4001);
      setPort(4022);
    });
    expect(storedPort()).toBe(4022);
  });

  test("is not taken for a server when the lock file cannot be read", () => {
    leaveUnknownServer("ts");
    const endCheck = lockHome("IMMEDIATE");
    const query = Database.prototype.query;
    let failures = 0;
    const spy = spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
      if (sql === "SELECT 1 FROM sqlite_master") {
        failures += 1;
        throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR_READ" });
      }
      return query.call(this, sql);
    } as typeof query);
    try {
      const { waitedMs } = withoutWaiting(() => setPort(4023), pauses => { if (pauses === 3) endCheck(); });
      expect(waitedMs).toBe(75);
      expect(failures).toBe(3);
    } finally { spy.mockRestore(); }
    expect(readFence(home)).toBe(2);
  });

  test("holds back a credential save whose server exited after the save joined it", async () => {
    leaveUnknownServer("ts");
    const stopServer = lockHome("EXCLUSIVE");
    const check = spawnChild("cli-check");
    withHomeWriteAuthority(home, () => {
      stopServer();
      check.holdingSync();
      check.letGo();
      const other = new Database(join(home, "config-mutation.sqlite"));
      try {
        withHomePublicationAuthority(home, () => {
          expect(check.ended()).toBe(true);
          holdWriterEpoch()();
          // No check can begin until the save is done.
          expect(refusal(() => other.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE")).message).toContain("locked");
        });
        other.exec("BEGIN IMMEDIATE; ROLLBACK");
      } finally { other.close(); }
    });
    expect((await check.result()).status).toBe("checked");
    expect(readFence(home)).toBe(1);
  }, SPAWN_BUDGET_MS);

  for (const engine of ["ts", "rust"]) {
    test(`is noticed when it follows a ${engine} server that exits while a write looks at its descriptor`, () => {
      leaveUnknownServer(engine);
      const stopServer = lockHome("EXCLUSIVE");
      let endCheck: (() => void) | undefined;
      const query = Database.prototype.query;
      const spy = spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
        if (sql === "SELECT 1 FROM sqlite_master" && !endCheck) {
          stopServer();
          endCheck = lockHome("IMMEDIATE");
          throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
        }
        return query.call(this, sql);
      } as typeof query);
      try {
        const { waitedMs } = withoutWaiting(() => setPort(4024), pauses => { if (pauses === 3) endCheck?.(); });
        expect(waitedMs).toBe(75);
      } finally { spy.mockRestore(); }
      expect(readFence(home)).toBe(2);
    });
  }

  for (const journal of ["delete", "wal"]) {
    test(`waits for a rename but not for a reader, and leaves the ${journal} database as it is`, () => {
      leaveUnknownServer("ts");
      const path = join(home, "config-mutation.sqlite");
      const reader = new Database(path);
      releases.push(() => reader.close());
      reader.query(`PRAGMA journal_mode = ${journal}`).get();
      reader.exec("BEGIN; SELECT * FROM home_writer_epoch");
      const before = readFileSync(path).toString("base64");
      const rename = holdFence(home, 0);
      expect(rename.fence).toBe(1);
      let open = true;
      const check = () => withConfigMutationCheckSync(() => { expect(open).toBe(false); return storedPort(); });
      const { value } = withoutWaiting(check, pauses => { if (pauses === 3) { rename.release(); open = false; } });
      expect(value).toBe(4005);
      expect(withoutWaiting(check).waitedMs).toBe(0);
      expect(readFileSync(path).toString("base64")).toBe(before);
    });
  }
});

describe("a check of a home in use", () => {
  test("joins a running server of this engine without changing its epoch", async () => {
    const server = spawnChild("server");
    await server.holding();
    const before = readFileSync(descriptorPath(), "utf8");
    expect(withConfigMutationCheckSync(() => storedPort())).toBe(4001);
    expect(readFileSync(descriptorPath(), "utf8")).toBe(before);
    expect(readFence(home)).toBe(1);
  }, SPAWN_BUDGET_MS);

  test("joins, like a credential write, a server that holds the lock but cannot be observed", async () => {
    const server = spawnChild("server");
    await server.holding();
    const unknown = JSON.stringify({ ...JSON.parse(readFileSync(descriptorPath(), "utf8")), startId: null });
    writeFileSync(descriptorPath(), unknown);
    expect(observeHolder(readHomeLeaseDescriptor(home)!)).toBe("unknown");
    const { value, waitedMs } = withoutWaiting(() => withConfigMutationCheckSync(() => storedPort()));
    expect(value).toBe(4001);
    expect(waitedMs).toBe(0);
    expect((await spawnChild("cli-credential", { hold: false }).result()).status).toBe("written");
    expect(existsSync(credentialPath())).toBe(true);
    expect(readFileSync(descriptorPath(), "utf8")).toBe(unknown);
    expect(readFence(home)).toBe(1);
  }, SPAWN_BUDGET_MS);

  for (const [name, transaction] of [["check", withConfigMutationCheckSync], ["write", withConfigMutationLockSync]] as const) {
    test(`makes the ${name} of another command beside the server wait`, async () => {
      leaveUnknownServer("ts");
      lockHome("EXCLUSIVE");
      const other = spawnChild("cli-check");
      await other.holding();
      other.letGo();
      expect(transaction(() => other.ended())).toBe(true);
      expect((await other.result()).status).toBe("checked");
    }, SPAWN_BUDGET_MS);
  }

  test("does not make a server wait for a config transaction", () => {
    const lease = acquireHomeLease({ role: "server" });
    releases.push(() => lease.release());
    const other = holdFence(home, 0);
    try {
      for (const transaction of [withConfigMutationCheckSync, withConfigMutationLockSync]) {
        const start = performance.now();
        expect(refusal(() => transaction(() => {})).message).toContain("already in progress");
        expect(performance.now() - start).toBeLessThan(1_000);
      }
    } finally { other.release(); }
  });

  test("a server's config save and a command's credential save beside it do not wait for each other", async () => {
    const lease = acquireHomeLease({ role: "server" });
    releases.push(() => lease.release());
    const busySignal = join(root, "busy");
    let command: ReturnType<typeof spawnChild> | undefined;
    withConfigMutationLockSync(() => {
      command = spawnChild("cli-credential", { hold: false, busySignal });
      const deadline = Date.now() + INTERNAL_DEADLINE_MS;
      while (!existsSync(busySignal) && Date.now() < deadline) Bun.sleepSync(10);
      expect(existsSync(busySignal)).toBe(true);
      // The command now waits for this transaction. Saving the config takes the credential publication fence.
      setPort(4060);
    });
    expect((await command!.result()).status).toBe("written");
    expect(existsSync(credentialPath())).toBe(true);
    expect(storedPort()).toBe(4060);
  }, SPAWN_BUDGET_MS);

  test("a credential save beside a server uses the config transaction its process has open", () => {
    const probeConfigTransaction = () => {
      const held = holdFence(home, 0);
      held.release();
      return held.fence;
    };
    leaveUnknownServer("ts");
    lockHome("EXCLUSIVE");
    withHomeWriteAuthority(home, () => {
      withConfigMutationLockSync(() => withHomePublicationAuthority(home, () => holdWriterEpoch()()));
      // The transaction above is closed, so the next save needs one of its own.
      expect(refusal(() => holdWriterEpoch()).message).toContain("withHomePublicationAuthority");
      withHomePublicationAuthority(home, () => {
        expect(probeConfigTransaction()).toBe("busy");
        withHomePublicationAuthority(home, () => holdWriterEpoch()());
      });
      expect(probeConfigTransaction()).toBe(1);
    });
  });

  test("is refused while another engine's server holds the home", async () => {
    const other = spawnChild("foreign-engine");
    await other.holding();
    const error = refusal(() => withConfigMutationCheckSync(() => { throw new Error("must not run"); }));
    expect(error).toBeInstanceOf(ConfigMutationLockError);
    expect(error.message).toContain("another engine");
  }, SPAWN_BUDGET_MS);

  for (const evidence of ["lease record", "descriptor of a start without locks"]) {
    test(`is refused after five seconds while the ${evidence} names a running process`, async () => {
      setPort(4030);
      const other = spawnChild("published-server");
      await other.holding();
      const holder = {
        role: "server", engine: "ts", pid: other.child.pid, startId: startIdentityOf(other.child.pid), bootId: null,
        ownerScope: selfHolderIdentity().ownerScope,
      };
      if (evidence === "lease record") setLeaseHolder(holder);
      else writeFileSync(descriptorPath(), JSON.stringify({ ...holder, schema: 1, homeId: "unlocked-home", version: "1", buildSha: null, writerEpoch: 7, stateRead: {}, engineSwitchBlocked: "home-lock-unsupported" }));
      let ran = false;
      const { value: error, waitedMs } = withoutWaiting(() => refusal(() => withConfigMutationCheckSync(() => { ran = true; })));
      expect(ran).toBe(false);
      expect(error.cause?.code).toBe("HOME_LEASE_HOLDER_RUNNING");
      expect(waitedMs).toBeGreaterThanOrEqual(5_000);
    }, SPAWN_BUDGET_MS);
  }

  test("waits for a config transaction of a process without a lease", () => {
    setPort(4040);
    const legacy = new Database(join(home, "config-mutation.sqlite"));
    legacy.exec("BEGIN IMMEDIATE");
    let open = true;
    try {
      const { value } = withoutWaiting(
        () => withConfigMutationCheckSync(() => { expect(open).toBe(false); return storedPort(); }),
        pauses => { if (pauses === 3) { legacy.exec("ROLLBACK"); open = false; } },
      );
      expect(value).toBe(4040);
    } finally { legacy.close(); }
  });

  test("is refused in a server that lost the home to a later writer", () => {
    const lease = acquireHomeLease({ role: "server" });
    releases.push(() => lease.release());
    expect(withConfigMutationCheckSync(() => "checked")).toBe("checked");
    const fence = new Database(join(home, "config-mutation.sqlite"));
    try { fence.query("UPDATE home_writer_epoch SET value = ?").run(lease.writerEpoch + 1); } finally { fence.close(); }
    expect(refusal(() => withConfigMutationCheckSync(() => {})).cause?.code).toBe("HOME_LEASE_STALE_EPOCH");
  });
});
