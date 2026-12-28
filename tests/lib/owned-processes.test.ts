import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireSpendLedgerServerLifecycle } from "../../src/server/index/spend-ledger-lifecycle";
import { SpendLedgerOwnerError } from "../../src/lib/spend-ledger-owner";
import { createChildShutdownHooks, observeOwnedTunnel, serverTracksChildren, spawnOwnedProcess } from "../../src/runtime/owned-processes";
import { createLinkSupervisor } from "../../src/link/supervisor";
import { startIdentityOf } from "../../src/lib/process-holder.mjs";
import * as processHolder from "../../src/lib/process-holder.mjs";
import { helperPath } from "../helpers/repo-root";
import { removeTreeWithRetry } from "../helpers/remove-tree";
import { COLD_SPAWN_BUDGET_MS, INTERNAL_DEADLINE_MS } from "../helpers/test-budget";

const names = ["acp", "agy", "cursor", "step", "ssh1", "ssh2"];
let home: string;
const servers: ReturnType<typeof Bun.spawn>[] = [];
const children = new Map<number, string>();
let previousHome: string | undefined;
beforeEach(() => {
  previousHome = process.env.OPENCODEX_HOME;
  home = mkdtempSync(join(tmpdir(), "ocx-children-"));
  process.env.OPENCODEX_HOME = home;
});
afterEach(async () => {
  for (const server of servers.splice(0)) {
    if (server.exitCode === null && server.signalCode === null) server.kill("SIGKILL");
    await server.exited;
  }
  for (const [pid, id] of children) {
    if (startIdentityOf(pid) === id) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
  children.clear();
  if (previousHome === undefined) delete process.env.OPENCODEX_HOME;
  else process.env.OPENCODEX_HOME = previousHome;
  removeTreeWithRetry(home);
});

async function start(mode: "spawn" | "restart" | "contend" | "disabled") {
  const marker = join(home, `ready-${servers.length}`);
  const child = Bun.spawn([process.execPath, helperPath("owned-processes-server.ts"), mode, marker], {
    env: { ...process.env, OPENCODEX_HOME: home, OPENCODEX_DISABLE_ORPHAN_CLEANUP: mode === "disabled" ? "1" : "0" },
    stdout: "ignore", stderr: "pipe",
  });
  servers.push(child);
  const stderr = new Response(child.stderr).text();
  const deadline = Date.now() + INTERNAL_DEADLINE_MS;
  while (!existsSync(marker)) {
    if (child.exitCode !== null || child.signalCode !== null) {
      const message = await stderr;
      if (mode === "contend" && message.includes("HOME_LEASE_BUSY")) return child;
      throw new Error(message);
    }
    if (Date.now() > deadline) throw new Error("proxy readiness deadline: " + readdirSync(home).join(", "));
    await Bun.sleep(10);
  }
  if (mode === "contend") throw new Error("second proxy acquired a live lease");
  if (mode === "spawn") {
    for (const name of names) {
      const pid = Number(readFileSync(join(home, name), "utf8"));
      const id = startIdentityOf(pid);
      if (!id) throw new Error("no OS child identity for " + name);
      children.set(pid, id);
    }
    expect(children.size).toBe(names.length);
  }
  return child;
}
const alive = () => [...children].filter(([pid, id]) => startIdentityOf(pid) === id).map(([pid]) => pid);
const registry = () => join(home, "owned-processes.json");
const read = () => JSON.parse(readFileSync(registry(), "utf8")) as { children: Array<{pid: number; startId: string}> };

// Preserve the original lease, boot identity and registration metadata. Some Windows
// runners end all six descendants along with the server. In that case model surviving
// children with real, bounded processes owned by this test, never external PIDs.
async function crashOwner(holder: Awaited<ReturnType<typeof start>>, initial?: ReturnType<typeof read>) {
  const rows = process.platform === "win32" ? initial ?? read() : undefined;
  if (rows) {
    expect(alive()).toHaveLength(names.length);
    expect(rows.children).toHaveLength(names.length);
    for (const [pid, startId] of children) {
      expect(rows.children).toContainEqual(expect.objectContaining({ pid, startId, ownerPid: holder.pid }));
    }
  }
  holder.kill("SIGKILL");
  await holder.exited;
  if (!rows) return;
  const survivors = alive();
  if (survivors.length === names.length) return;

  // A partial exit or an unreadable identity must not turn into a passing recovery.
  expect(survivors).toEqual([]);
  for (const pid of children.keys()) {
    let code: string | undefined;
    try { process.kill(pid, 0); } catch (error) { code = (error as NodeJS.ErrnoException).code; }
    expect(code).toBe("ESRCH");
  }
  expect(read()).toEqual(rows);
  children.clear();
  for (const row of rows.children) {
    const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 90000)"]);
    servers.push(child);
    const id = startIdentityOf(child.pid);
    if (!id) throw new Error("missing fixture process creation identity");
    children.set(child.pid, id);
    row.pid = child.pid;
    row.startId = id;
  }
  writeFileSync(registry(), JSON.stringify(rows));
  expect(alive()).toHaveLength(names.length);
}

test("a refused proxy cannot reap live children and a post-SIGKILL restart reaps every managed child", async () => {
  const holder = await start("spawn");
  await start("contend");
  expect(alive()).toHaveLength(names.length);
  await crashOwner(holder);
  expect(alive()).toHaveLength(names.length);
  const disabled = await start("disabled");
  expect(alive()).toHaveLength(names.length);
  disabled.kill("SIGKILL");
  await disabled.exited;
  await start("restart");
  expect(alive()).toEqual([]);
  expect(read().children).toEqual([]);
}, COLD_SPAWN_BUDGET_MS);

test("a live unrelated PID with a mismatched startId survives recovery", async () => {
  const holder = await start("spawn");
  const data = read();
  const lease = JSON.parse(readFileSync(join(home, "home-lease.json"), "utf8"));
  expect(data.children).toHaveLength(names.length);
  for (const [pid, startId] of children) {
    expect(data.children).toContainEqual(expect.objectContaining({ pid, startId, engine: "ts", writerEpoch: lease.writerEpoch, bootId: lease.bootId }));
  }
  for (const id of ["lnk_0123456789abcdef", "lnk_1123456789abcdef"]) {
    expect(existsSync(join(home, "link", id + ".pid"))).toBe(false);
  }
  await crashOwner(holder, data);
  const other = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 90000)"]);
  servers.push(other);
  const startId = startIdentityOf(other.pid)!;
  const wrong = startId.replace(/\d+$/, digits => String(BigInt(digits) + 1n));
  data.children.push({ ...data.children[0]!, pid: other.pid, startId: wrong });
  writeFileSync(registry(), JSON.stringify(data));
  await start("restart");
  expect(startIdentityOf(other.pid)).toBe(startId);
  expect(other.signalCode).toBeNull();
  expect(alive()).toEqual([]);
}, COLD_SPAWN_BUDGET_MS);

test("a refused spend lock cannot sweep and a corrupt registry prevents managed launches", async () => {
  const holder = await start("spawn");
  await crashOwner(holder);
  const original = readFileSync(registry(), "utf8");
  const lock = new Database(join(home, "spend-ledger-owner.sqlite"));
  lock.exec("BEGIN IMMEDIATE");
  try {
    expect(() => acquireSpendLedgerServerLifecycle(home)).toThrow(SpendLedgerOwnerError);
    expect(alive()).toHaveLength(names.length);
    expect(readFileSync(registry(), "utf8")).toBe(original);
    expect(serverTracksChildren()).toBe(false);
  } finally { lock.close(); }
  writeFileSync(registry(), "broken");
  const lifecycle = acquireSpendLedgerServerLifecycle(home);
  try {
    let launched = false;
    expect(() => spawnOwnedProcess("cli", () => { launched = true; throw new Error("launched"); })).toThrow("unconfirmed");
    expect(launched).toBe(false);
    expect(alive()).toHaveLength(names.length);
    expect(readFileSync(registry(), "utf8")).toBe("broken");
  } finally { await lifecycle.releaseAfterFailedStart(); }
  expect(serverTracksChildren()).toBe(false);
}, COLD_SPAWN_BUDGET_MS);

test("replacement during registration kills the new handle and blocks further launches", async () => {
  const lifecycle = acquireSpendLedgerServerLifecycle(home);
  try {
    const replacement = '{"schema":1,"children":[]}';
    let child: ReturnType<typeof Bun.spawn> | undefined;
    expect(() => spawnOwnedProcess("acp", () => {
      child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 90000)"]);
      servers.push(child);
      writeFileSync(registry(), replacement);
      return child;
    })).toThrow("register managed child");
    await child!.exited;
    expect(child!.signalCode !== null || child!.exitCode !== 0).toBe(true);
    expect(readFileSync(registry(), "utf8")).toBe(replacement);
    expect(() => spawnOwnedProcess("acp", () => { throw new Error("launched"); })).toThrow("unconfirmed");
  } finally { lifecycle.release(); }
});

test("an exit while a second listener owns the lease cannot overwrite a replacement registry", async () => {
  const lifecycle = acquireSpendLedgerServerLifecycle(home);
  const second = acquireSpendLedgerServerLifecycle(home);
  const replacement = '{"schema":1,"children":[]}';
  try {
    const child = spawnOwnedProcess("cli", () => Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 90000)"]));
    servers.push(child);
    expect(read().children).toHaveLength(1);
    lifecycle.release();
    expect(serverTracksChildren()).toBe(true);
    writeFileSync(registry(), replacement);
    child.kill("SIGKILL");
    await child.exited;
    expect(readFileSync(registry(), "utf8")).toBe(replacement);
  } finally {
    lifecycle.release();
    second.release();
  }
});

test("no lock or disabled recovery leaves legacy SSH records and processes untouched", async () => {
  const previous = process.env.OPENCODEX_DISABLE_ORPHAN_CLEANUP;
  const exec = Database.prototype.exec;
  for (const mode of ["disabled", "unsupported"]) {
    process.env.OPENCODEX_DISABLE_ORPHAN_CLEANUP = mode === "disabled" ? "1" : "0";
    const mock = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string, ...args: never[]) {
      if (mode === "unsupported" && sql.includes("BEGIN EXCLUSIVE")) throw Object.assign(new Error("unsupported"), { code: "SQLITE_IOERR_LOCK" });
      return exec.call(this, sql, ...args);
    });
    const lifecycle = acquireSpendLedgerServerLifecycle(home);
    const actions: string[] = [];
    const record = { id: "lnk_0123456789abcdef", alias: "pen-alpha", direction: "hub-initiated" as const,
      hostKeyFingerprint: null, tunnelPort: 19002, apiKeyId: "test", createdAt: new Date().toISOString(), routes: ["lan", "pen-alpha"] };
    const supervisor = createLinkSupervisor({
      platform: "linux", readStore: () => ({ version: 1, listenerPort: 19001, links: [record] }),
      readPidfile: () => ({ version: 1, linkId: record.id, pid: 42, argv: ["ssh"], startTime: 4242 }),
      readProcessArgv: () => ["ssh"], readProcessStartTime: () => 4242, processAlive: () => true,
      killProcess: () => actions.push("kill"), removePidfile: () => actions.push("remove"),
    });
    try {
      supervisor.start();
      expect(actions).toEqual([]);
      expect(supervisor.status()[0]).toMatchObject({ orphan: "orphan-unverified" });
    } finally {
      await supervisor.stop();
      lifecycle.release();
      mock.mockRestore();
      if (previous === undefined) delete process.env.OPENCODEX_DISABLE_ORPHAN_CLEANUP;
      else process.env.OPENCODEX_DISABLE_ORPHAN_CLEANUP = previous;
    }
  }
});

test("replacing a registry between observation and signal protects its live target", async () => {
  const holder = await start("spawn");
  await crashOwner(holder);
  const replacement = '{"schema":1,"children":[]}';
  const kill = process.kill.bind(process);
  let replaced = false;
  const observation = spyOn(process, "kill").mockImplementation((pid, signal) => {
    if (!replaced && signal === 0 && children.has(pid)) {
      writeFileSync(registry(), replacement);
      replaced = true;
    }
    return kill(pid, signal);
  });
  try {
    const lifecycle = acquireSpendLedgerServerLifecycle(home);
    try {
      expect(replaced).toBe(true);
      expect(readFileSync(registry(), "utf8")).toBe(replacement);
      expect(alive()).toHaveLength(names.length);
      expect(() => spawnOwnedProcess("ssh", () => { throw new Error("launched"); })).toThrow("unconfirmed");
    } finally { lifecycle.release(); }
  } finally { observation.mockRestore(); }
}, COLD_SPAWN_BUDGET_MS);

test("a lock-unsupported home records a real managed child privately and leaves other owners untouched", async () => {
  const holder = await start("spawn");
  await crashOwner(holder);
  const previous = readFileSync(registry(), "utf8");
  const exec = Database.prototype.exec;
  const unsupported = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string, ...args: never[]) {
    if (sql.includes("BEGIN")) throw Object.assign(new Error("unsupported"), { code: "SQLITE_IOERR_LOCK" });
    return exec.call(this, sql, ...args);
  });
  try {
    const lifecycle = acquireSpendLedgerServerLifecycle(home);
    try {
      const child = spawnOwnedProcess("ssh", () => Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 90000)"]), "owned-test");
      servers.push(child);
      const files = readdirSync(home).filter(name => /^owned-processes-.*\.json$/.test(name));
      expect(files).toHaveLength(1);
      const path = join(home, files[0]!);
      expect(JSON.parse(readFileSync(path, "utf8")).children).toMatchObject([{
        pid: child.pid, startId: startIdentityOf(child.pid), ownerPid: process.pid, engine: "ts", writerEpoch: 2,
      }]);
      expect(readFileSync(registry(), "utf8")).toBe(previous);
      expect(observeOwnedTunnel(home, "owned-test")).toEqual({ state: "running", pid: child.pid });
      expect(alive()).toHaveLength(names.length);
      child.kill("SIGKILL");
      await child.exited;
      expect(existsSync(path)).toBe(false);
      expect(alive()).toHaveLength(names.length);
      expect(readFileSync(registry(), "utf8")).toBe(previous);
    } finally { lifecycle.release(); }
  } finally { unsupported.mockRestore(); }
}, COLD_SPAWN_BUDGET_MS);

for (const descriptor of ["missing", "replaced"]) {
  test(`doctor finds a surviving private tunnel with a ${descriptor} lease descriptor`, async () => {
    const exec = Database.prototype.exec;
    const unsupported = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, sql: string, ...args: never[]) {
      if (sql.includes("BEGIN")) throw Object.assign(new Error("unsupported"), { code: "SQLITE_IOERR_LOCK" });
      return exec.call(this, sql, ...args);
    });
    try {
      const first = acquireSpendLedgerServerLifecycle(home);
      let child: ReturnType<typeof Bun.spawn>;
      try {
        child = spawnOwnedProcess("ssh", () => Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 90000)"]), "prior");
        servers.push(child);
      } finally { first.release(); }
      const name = readdirSync(home).find(file => /^owned-processes-[a-f0-9]{64}\.json$/.test(file))!;
      const path = join(home, name);
      const bytes = readFileSync(path, "utf8");
      if (descriptor === "missing") unlinkSync(join(home, "home-lease.json"));
      const next = descriptor === "replaced" ? acquireSpendLedgerServerLifecycle(home) : undefined;
      try {
        expect(observeOwnedTunnel(home, "prior")).toEqual({ state: "running", pid: child.pid });
        expect(child.exitCode).toBeNull();
        expect(readFileSync(path, "utf8")).toBe(bytes);
      } finally { next?.release(); }
    } finally { unsupported.mockRestore(); }
  });
}

test("a probe that exited before registration keeps its output and permits the next launch", async () => {
  const lifecycle = acquireSpendLedgerServerLifecycle(home);
  try {
    const probe = Bun.spawn([process.execPath, "-e", 'console.log("version"); console.error("diagnostic"); process.exitCode = 7'], {
      stdout: "pipe", stderr: "pipe",
    });
    await probe.exited;
    const completed = spawnOwnedProcess("acp", () => probe);
    expect(await completed.exited).toBe(7);
    expect(await new Response(completed.stdout).text()).toBe("version\n");
    expect(await new Response(completed.stderr).text()).toBe("diagnostic\n");
    const live = spawnOwnedProcess("cli", () => Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 90000)"]));
    servers.push(live);
    expect(read().children.map(c => c.pid)).toEqual([live.pid]);
    live.kill("SIGKILL");
    await live.exited;
  } finally { lifecycle.release(); }
});

test("an unreadable live child identity still kills the handle and suspends launches", async () => {
  const lifecycle = acquireSpendLedgerServerLifecycle(home);
  const child = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 90000)"]);
  servers.push(child);
  const identity = processHolder.startIdentityOf;
  const unreadable = spyOn(processHolder, "startIdentityOf").mockImplementation(pid => pid === child.pid ? undefined : identity(pid));
  try {
    expect(() => spawnOwnedProcess("acp", () => child)).toThrow("register managed child");
    await child.exited;
    expect(child.signalCode !== null || child.exitCode !== 0).toBe(true);
    expect(() => spawnOwnedProcess("ssh", () => { throw new Error("launched"); })).toThrow("unconfirmed");
  } finally { unreadable.mockRestore(); lifecycle.release(); }
});

test("the exit hook signals only children that have not exited", () => {
  const killed: number[] = [];
  const hooks = createChildShutdownHooks(pid => { killed.push(pid); });
  const child = (pid: number, exitCode: number | null = null, signalCode: NodeJS.Signals | null = null) =>
    Object.assign(new EventEmitter(), { pid, exitCode, signalCode });
  const reported = child(101);
  // 102 and 103 have exited, but their "exit" listeners have not run yet.
  for (const tracked of [reported, child(102, 0), child(103, null, "SIGKILL"), child(104)]) hooks.track(tracked);
  reported.emit("exit");
  hooks.killAll();
  expect(killed).toEqual([104]);
});
