import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, fsyncSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Server } from "node:net";
import { basename, dirname, join } from "node:path";
import { ownerScope, selfStartIdentity } from "../../src/lib/process-holder.mjs";
import {
  bunRetryBudget, installTreeFailures, listeningPorts, parseSelectorArguments, posixSelectorInvocation, runSelector, selectorOwnerScope, selectorRuntimeCandidates,
  selectorTimeout, settleStartAttempts, START_WINDOW_SECONDS, windowsSelectorLines, type PrepareRollback, type SelectorOptions,
} from "../../src/update/selector.mjs";
import { verifyInstallTree } from "../../src/update/transactional-install.mjs";
import { createSelectorFixture, deadOwner, deadPid, folderIdentity, liveOwner, writeTree, type SelectorFixture } from "../helpers/update-selector-fixture";

let fx: SelectorFixture;
beforeEach(() => { fx = createSelectorFixture(); });
afterEach(() => fx.cleanup());

// On Windows the time that a worker really has. The first PowerShell of a machine alone can take five seconds.
const run = (options: Partial<SelectorOptions> = {}) => runSelector({ home: fx.home, root: fx.live, budgetMs: process.platform === "win32" ? 17_000 : 5_000, ...options });
/** Every name under the installation scope and the exact journal bytes. */
const picture = () => ({
  folders: readdirSync(fx.scope, { recursive: true }).map(String).sort(),
  journal: existsSync(fx.journalPath) && statSync(fx.journalPath).isFile() ? readFileSync(fx.journalPath, "utf8") : null,
});
const hook = (events: string[] = [], ok = true): PrepareRollback => ({ reason }) => {
  events.push(reason);
  return { ok, release: () => { events.push("release"); } };
};
const startId = "a".repeat(32);
const BOOT = "fixture-boot";
const starts = (count: number, at = 100) => Array.from({ length: count }, (_, index) => ({ id: "start-id-" + index, at: at + index, boot: BOOT, slot: "new" }));
const at = (uptime: number, boot = BOOT) => ({ uptime: () => uptime, boot: () => boot });
const linkType = process.platform === "win32" ? "junction" : "dir";

describe("an empty slot", () => {
  test("a power loss between the two renames puts the previous version back and cancels the update", async () => {
    fx.slot("vacant");
    fx.writeJournal();
    expect(await run()).toMatchObject({ code: 0, outcome: "restored" });
    expect(fx.version()).toBe("1.0.0");
    expect(fx.readJournal()).toMatchObject({ phase: "cancelled", reason: "interrupted-swap", revision: 5, owner: { epoch: 1 } });
    expect(existsSync(fx.previous)).toBe(false);
    expect(readdirSync(fx.update)).toEqual(["journal.json"]);
  });

  test("a device number that changed with the reboot does not matter", async () => {
    const renumbered = (install: { identity: string }) => ({ ...install, identity: install.identity.replace(/^\d+/, device => String(Number(device) + 1)) });
    const cases = [["vacant", "activating", "restored", "1.0.0"], ["new", "swapped", "starting-new-version", "2.0.0"], ["old", "swapped", "cancelled", "1.0.0"], ["new", "rolling_back", "restored", "1.0.0"]] as const;
    for (const [slot, phase, outcome, version] of cases) {
      fx.cleanup();
      fx = createSelectorFixture();
      fx.slot(slot);
      fx.writeJournal({ phase, from: renumbered(fx.from), to: renumbered(fx.to) });
      expect([slot, phase, (await run({ prepareRollback: hook() })).outcome, fx.version()]).toEqual([slot, phase, outcome, version]);
    }
  });

  test("proof of a prepared rollback ends when the new version stayed in the slot and could start", async () => {
    // The owner died before the park, after a failed one, or after the old version was to go into an empty slot.
    for (const fields of [{ step: "before-park" }, { step: "parked", parkedDir: fx.failed }, { step: "parked" }]) {
      fx.cleanup();
      fx = createSelectorFixture();
      fx.writeJournal({ phase: "rolling_back", rollbackPrepared: 1, ...fields, ...(fields.parkedDir ? { parkedDir: fx.failed } : {}) });
      expect(await run({ startId })).toMatchObject({ code: 0, outcome: "rollback-deferred" });
      // It ran. Then an installation by hand is interrupted and leaves the slot empty.
      rmSync(fx.live, { recursive: true });
      expect([fields, await run()]).toMatchObject([fields, { code: 75, outcome: "rollback-unproven" }]);
      expect(fx.version(fx.previous)).toBe("1.0.0");
    }
    // Without the run in between, only a park that is still there counts.
    // It is not the launcher's rollback, whose own record is judged in update-selector-landed.test.ts.
    fx.writeJournal({ phase: "rolling_back", step: "before-park", rollbackPrepared: 1 });
    expect((await run()).outcome).toBe("rollback-unproven");
    writeTree(fx.failed, "2.0.0");
    expect((await run()).outcome).toBe("restored");
  });

  test("the new version does not start while proof of a prepared rollback stands, whatever keeps it from being cleared", async () => {
    const full = () => { throw Object.assign(new Error("fixture"), { code: "ENOSPC" }); };
    const lock = () => writeFileSync(join(fx.update, "journal.lock"), JSON.stringify({
      schema: 1, kind: "update", home: fx.home, pid: process.pid, startId: selfStartIdentity() ?? null, ownerScope: ownerScope(), token: randomUUID(), acquiredAt: 1, expiresAt: 2,
    }));
    const troubles: [string, Partial<SelectorOptions>, () => void][] = [
      ["the disk is full", { io: { write: full } }, () => {}],
      ["only the journal cannot be written", { io: { write: (fd: number, text: string) => { if (text.includes('"revision":4')) full(); writeFileSync(fd, text); } } }, () => {}],
      ["nothing can be synced", { io: { fsync: full } }, () => {}],
      ["another process has the lock", { budgetMs: 300 }, lock],
      ["the previous version cannot be looked at", {}, () => { const { from } = fx.readJournal(); fx.writeJournal({ ...fx.readJournal(), from: { ...from, root: join(fx.base, "elsewhere") } }); }],
      ["the installation cannot be identified", {}, () => { rmSync(fx.live, { recursive: true }); mkdirSync(fx.live); }],
    ];
    for (const step of [{ step: "parked" }, { step: "before-park" }]) for (const [name, options, trouble] of troubles) {
      fx.cleanup();
      fx = createSelectorFixture();
      fx.writeJournal({ phase: "rolling_back", rollbackPrepared: 1, ...step });
      trouble();
      expect([name, await run(options)]).toMatchObject([name, { code: 75, outcome: "rollback-proof-open" }]);
      expect(fx.readJournal().rollbackPrepared).toBe(1);
      expect(existsSync(fx.live)).toBe(true);
    }
    // Once it can be cleared the version starts, and an empty slot later finds no proof.
    fx.cleanup();
    fx = createSelectorFixture();
    fx.writeJournal({ phase: "rolling_back", rollbackPrepared: 1, step: "parked" });
    expect((await run({ io: { write: full } })).code).toBe(75);
    expect(await run()).toMatchObject({ code: 0, outcome: "rollback-deferred" });
    rmSync(fx.live, { recursive: true });
    expect(await run()).toMatchObject({ code: 75, outcome: "rollback-unproven" });
    // Nothing to protect: a living owner looks after its own proof, and without proof errors let the service start.
    fx.cleanup();
    fx = createSelectorFixture();
    fx.writeJournal({ phase: "rolling_back", rollbackPrepared: 1, owner: liveOwner() });
    expect(await run({ io: { write: full } })).toMatchObject({ code: 0, outcome: "owner-alive" });
    for (const phase of ["rolling_back", "swapped"]) {
      fx.writeJournal({ phase });
      expect(await run({ io: { write: full } })).toMatchObject({ code: 0, error: { code: "ENOSPC" } });
    }
    fx.writeJournal({ phase: "swapped", rollbackPrepared: 1 });
    expect((await run({ io: { write: full } })).code).toBe(0);
    // Neither is a proof of an earlier owner, which nobody would believe.
    fx.writeJournal({ phase: "rolling_back", step: "parked", rollbackPrepared: 1, owner: { ...deadOwner(), epoch: 2 } });
    let holds = 0;
    expect(await run({ io: { write: full }, onHold: () => { holds += 1; } })).toMatchObject({ code: 0, error: { code: "ENOSPC" } });
    expect(holds).toBe(0);
  });

  test("a rollback of this very run that fails leaves no version to start with its proof standing", async () => {
    for (const failing of [1, 2]) {
      fx.cleanup();
      fx = createSelectorFixture();
      fx.writeJournal({ phase: "rolling_back", step: "restore-files" });
      let moves = 0;
      // The first move parks the new version, the second fills the slot. After either failure the new version is back.
      const rename = (from: string, to: string) => { if (++moves === failing) throw Object.assign(new Error("fixture"), { code: "EIO" }); renameSync(from, to); };
      const result = await run({ prepareRollback: hook(), io: { rename } });
      expect([failing, fx.version(), result]).toMatchObject([failing, "2.0.0", { code: 75, outcome: "rollback-proof-open", error: { code: "EIO" } }]);
      // The next run owns the record of a dead process and goes on.
      fx.writeJournal({ ...fx.readJournal(), owner: { ...deadOwner(), epoch: fx.readJournal().owner.epoch } });
      expect((await run({ prepareRollback: hook() })).outcome).toBe("restored");
    }
  });

  test("only the takeover that this run wrote ends with it, not the proof of an owner that came in between", async () => {
    // The hook takes time. Meanwhile somebody else becomes the owner of the same or of another attempt.
    for (const attempt of [fx.attempt, randomUUID()]) for (const [owner, code, outcome] of [
      [liveOwner(), 0, "failed"], [{ ...deadOwner(), epoch: 7 }, 75, "rollback-proof-open"],
    ] as const) {
      fx.writeJournal({ phase: "rolling_back", owner: deadOwner() });
      let text = "";
      const prepareRollback: PrepareRollback = () => {
        text = fx.writeJournal({ attempt, phase: "rolling_back", revision: 9, owner, rollbackPrepared: owner.epoch });
        return { ok: true };
      };
      expect(await run({ prepareRollback })).toMatchObject({ code, outcome, error: { code: "ESELECTORCAS" } });
      expect(readFileSync(fx.journalPath, "utf8")).toBe(text);
      expect(fx.version()).toBe("2.0.0");
    }
    // A takeover that is on disk counts, although the run failed right after it.
    fx.writeJournal({ phase: "rolling_back", owner: deadOwner() });
    let published = false;
    const fsync = (fd: number) => {
      if (published || (published = fx.readJournal().rollbackPrepared === 2)) throw Object.assign(new Error("fixture"), { code: "EIO" });
      fsyncSync(fd);
    };
    expect(await run({ prepareRollback: hook(), io: { fsync } })).toMatchObject({ code: 75, outcome: "rollback-proof-open", error: { code: "EIO" } });
  });

  test("Node on macOS leaves a standing proof to a Bun, and to nobody else", async () => {
    fx.writeJournal({ phase: "rolling_back", step: "parked", rollbackPrepared: 1 });
    fx.writeDeadLock();
    const mac = { platform: "darwin", underBun: false };
    const result = await run({ host: mac, io: { startIdentity: () => undefined } });
    expect(result).toMatchObject({ code: 75, outcome: "rollback-proof-open", error: { code: "ESELECTORIDENTITY" }, installation: fx.live });
    expect(bunRetryBudget(result, 9_000, mac)).toBe(9_000);
    expect(bunRetryBudget({ ...result, outcome: "state-restore-unfinished" }, 9_000, mac)).toBe(0);
    expect(fx.readJournal().rollbackPrepared).toBe(1);
  });

  test("the intent is on disk before the folder moves", async () => {
    let intent: unknown;
    fx.slot("vacant");
    fx.writeJournal();
    const rename = (from: string, to: string) => { intent = fx.readJournal().step; renameSync(from, to); };
    expect((await run({ io: { rename } })).outcome).toBe("restored");
    expect(intent).toBe("restore-previous");
  });

  for (const phase of ["swapped", "probation", "rolling_back"]) {
    test(phase + " without evidence moves nothing and asks for safe mode", async () => {
      fx.slot("vacant");
      fx.writeJournal({ phase, step: "parked" });
      const before = picture();
      expect(await run()).toMatchObject({ code: 75, outcome: "rollback-unproven" });
      expect(picture()).toEqual(before);
    });
  }

  test("a new version that was started before its record was written needs evidence too", async () => {
    fx.slot("vacant");
    fx.writeJournal({ newVersionStarted: true });
    expect((await run()).code).toBe(75);
    expect(fx.version()).toBeNull();
  });

  test("a prepared rollback is finished, holds the failed version back and closes", async () => {
    fx.slot("vacant");
    fx.writeJournal({ phase: "rolling_back", step: "parked", rollbackPrepared: 1, heldVersions: ["1.9.0"] });
    expect(await run()).toMatchObject({ code: 0, outcome: "restored" });
    expect(fx.version()).toBe("1.0.0");
    expect(fx.readJournal()).toMatchObject({ phase: "closed", step: "restored", rollbacksUsed: 1, heldVersions: ["1.9.0", "2.0.0"] });
  });

  test("evidence of an earlier owner does not count", async () => {
    fx.slot("vacant");
    fx.writeJournal({ phase: "rolling_back", rollbackPrepared: 1, owner: { ...deadOwner(), epoch: 2 } });
    expect((await run()).code).toBe(75);
  });

  test("no previous version, or an incomplete one, is recorded as recovery and keeps every folder", async () => {
    fx.slot("vacant");
    truncateSync(join(fx.previous, "node_modules", "bun", "bin", "bun.exe"), 10);
    fx.writeJournal();
    const folders = picture().folders;
    expect(await run()).toMatchObject({ code: 75, outcome: "no-usable-version" });
    expect(picture().folders).toEqual(folders);
    expect(fx.readJournal()).toMatchObject({ phase: "recovery_required" });
    rmSync(fx.previous, { recursive: true });
    expect((await run()).code).toBe(75);
    writeTree(fx.live, "3.0.0");
    expect(await run()).toMatchObject({ code: 0, outcome: "recovery-required" });
  });

  test("another folder with the same version is not taken for the recorded one", async () => {
    fx.slot("vacant");
    renameSync(fx.previous, fx.previous + "-aside");
    writeTree(fx.previous, "1.0.0");
    fx.writeJournal();
    expect((await run()).code).toBe(75);
    expect(fx.version()).toBeNull();
  });

  test("a changed time means another folder, as for the updater", async () => {
    fx.slot("vacant");
    fx.writeJournal();
    writeFileSync(join(fx.previous, ".DS_Store"), "");
    // The clock of the file system may not have moved on yet.
    utimesSync(fx.previous, new Date(), new Date(Date.now() + 5_000));
    expect(await run()).toMatchObject({ code: 75, outcome: "no-usable-version" });
    expect(fx.version(fx.previous)).toBe("1.0.0");
  });

  test("a folder that exists but is empty may be an npm install in progress", async () => {
    fx.slot("vacant");
    mkdirSync(fx.live);
    fx.writeJournal();
    const before = picture();
    expect(await run()).toMatchObject({ code: 0, outcome: "unreadable-installation" });
    expect(picture()).toEqual(before);
  });
});

describe("a rollback fill needs proof that nothing runs", () => {
  const inHome = (name: string, value: unknown) => writeFileSync(join(fx.home, name), typeof value === "string" ? value : JSON.stringify(value));
  const servers: Server[] = [];
  const listen = async (host = "127.0.0.1") => {
    const server = createServer(socket => socket.destroy());
    await new Promise<void>((done, fail) => { server.once("error", fail); server.listen(0, host, done); });
    servers.push(server);
    return (server.address() as AddressInfo).port;
  };
  afterEach(async () => { for (const server of servers.splice(0)) await new Promise(done => server.close(done)); });
  const self = () => ({ pid: process.pid, startTime: selfStartIdentity(), ownerScope: ownerScope() });
  const gone = () => ({ pid: deadPid(), startTime: selfStartIdentity(), ownerScope: ownerScope() });
  /** The slot is empty although the rollback was prepared, or the new version is in it and the hook prepares. */
  const situations = [["vacant", undefined], ["new", hook()]] as const;
  const begin = (slot: "vacant" | "new") => {
    fx.cleanup();
    fx = createSelectorFixture();
    fx.slot(slot);
    return fx.writeJournal({ phase: "rolling_back", ...(slot === "vacant" ? { step: "parked", rollbackPrepared: 1 } : {}) });
  };

  test("an open port, a recorded process and every record that proves nothing mean safe mode and no move", async () => {
    const port = await listen();
    const obstacles: [string, () => void][] = [
      ["configured port", () => inHome("config.json", { port })],
      ["configured port on every address", () => inHome("config.json", { port, hostname: "0.0.0.0" })],
      ["recorded port", () => inHome("runtime-port.json", { ...gone(), port })],
      ["recorded process", () => inHome("runtime-port.json", { ...self(), port: 1 })],
      ["PID file", () => inHome("ocx.pid", String(process.pid))],
      ["PID file next to the record of another process", () => { inHome("ocx.pid", String(process.pid)); inHome("runtime-port.json", { ...gone(), port: 1 }); }],
      ["process of another machine", () => inHome("runtime-port.json", { ...gone(), port: 1, ownerScope: { ...ownerScope(), host: "f".repeat(32) } })],
      ["damaged record", () => inHome("runtime-port.json", "{")],
      ["record without a port", () => inHome("runtime-port.json", gone())],
      ["damaged PID file", () => inHome("ocx.pid", "12x")],
      ["damaged configuration", () => inHome("config.json", "{")],
      ["address that is not on this machine", () => inHome("config.json", { port: 1, hostname: "does-not-exist.invalid" })],
    ];
    for (const [slot, prepareRollback] of situations) for (const [name, obstacle] of obstacles) {
      begin(slot);
      obstacle();
      const before = picture();
      expect([slot, name, await run({ prepareRollback })]).toMatchObject([slot, name, { code: 75, outcome: "runtime-not-stopped" }]);
      expect(picture()).toEqual(before);
    }
  }, 60_000);

  test("a listener on either loopback address counts, however the address is written", async () => {
    const ports = [["IPv4", await listen("127.0.0.1")]] as [string, number][];
    // A machine without IPv6 cannot have the other listener.
    try { ports.push(["IPv6", await listen("::1")]); } catch (error) { if (!["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes((error as NodeJS.ErrnoException).code!)) throw error; }
    for (const [family, port] of ports) for (const address of [undefined, "", "localhost", "127.0.0.1", "127.0.0.2", "::1", "[::1]", "0.0.0.0", "::", "0:0:0:0:0:0:0:0", "*"]) {
      begin("vacant");
      inHome("config.json", { port, hostname: address });
      expect([family, address, await run()]).toMatchObject([family, address, { code: 75, outcome: "runtime-not-stopped" }]);
      begin("vacant");
      inHome("runtime-port.json", { ...gone(), port, hostname: address });
      expect([family, address, await run()]).toMatchObject([family, address, { code: 75, outcome: "runtime-not-stopped" }]);
    }
  }, 60_000);

  test("the listening ports are read from what the system lists, whatever its language", () => {
    const linux = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0200007F:2774 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1 0 100 0 0 10 0",
      "   1: 0100007F:A001 0100007F:2775 01 00000000:00000000 00:00000000 00000000  1000        0 2 1 0 20 4 30 10 -1",
      "   2: 00000000000000000000000001000000:01BB 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000 0 0 3 1 0 100 0 0 10 0",
    ].join("\n");
    expect([...listeningPorts(linux, "linux")!].sort((left, right) => left - right)).toEqual([443, 10100]);
    const windows = ["", "Aktive Verbindungen", "", "  Proto  Lokale Adresse         Remoteadresse          Status",
      "  TCP    0.0.0.0:135            0.0.0.0:0              ABHÖREN", "  TCP    127.0.0.2:10100        0.0.0.0:0              ABHÖREN",
      "  TCP    192.168.1.5:52000      52.1.2.3:443           HERGESTELLT", "  TCP    [::1]:8080             [::]:0                 ABHÖREN", "  UDP    0.0.0.0:5353           *:*"].join("\r\n");
    expect([...listeningPorts(windows, "win32")!].sort((left, right) => left - right)).toEqual([135, 8080, 10100]);
    // A list without its head, or a Windows without any listener, was not read.
    for (const [text, platform] of [["", "linux"], ["something else", "linux"], ["", "win32"], ["Access denied", "win32"]] as const) expect(listeningPorts(text, platform)).toBeNull();
    expect(listeningPorts(linux.split("\n")[0]!, "linux")).toEqual(new Set());
    // One row that cannot be read could be the listener in question, so the whole list proves nothing.
    const rest = " 00000000:00000000 00:00000000 00000000  1000        0 1 1 0 100 0 0 10 0";
    for (const row of ["   3: 0200007F:2774 00000000:0000 FF" + rest, "   3: 0200007F:2774 00000000:0000 00" + rest, "   3: 0200007F0:2774 00000000:0000 0A" + rest,
      "   3: 0200007F:2774 00000000:0000 0A" + rest.replace(/1 1 0 100.*/, "1 corrupt-tail"), "   3: 0200007F:2774 00000000:0000 0A" + rest + " more", "   3: 0200007F:2774 00000000:0000 0A" + rest.replace(/ 10 0$/, ""),
      "   3: 0200007F:2774 00000000:0000 01" + rest.replace(/ 0 100/, " zz 100"), "   3: 02007F:2774 00000000:0000 0A" + rest, "   3: 0200007F:2774 " + "0".repeat(32) + ":0000 0A" + rest, "   3: 0200007F:2774 00000000:0000 0A 0000", "   3: 0200007F:27", "   3: 0200007F:2774 00000000:0000", "   3: 0200007F 00000000:0000 0A 0", "garbage", "   0200007F:2774 00000000:0000 0A 0"]) {
      expect([row, listeningPorts(linux + "\n" + row, "linux")]).toEqual([row, null]);
      expect([row, listeningPorts(linux.replace("\n", "\n" + row + "\n"), "linux")]).toEqual([row, null]);
    }
    for (const row of ["  TCP    127.0.0.1:10100        999.999.999.999:99999  ESTABLISHED", "  TCP    127.0.0.1:10100        10.0.0.1:99999         ESTABLISHED", "  TCP    999.0.0.1:10100        0.0.0.0:0              LISTENING",
      "  TCP    [::1::2]:80            [::]:0                 LISTENING", "  TCP    [::1]:80               [fe80:::1]:5           ESTABLISHED", "  TCP    1.2.3.4:80             5.6.7.8:9              ESTABLISHED  more", "  TCP    0.0.0.0:80800          0.0.0.0:0              LISTENING", "  TCP    localhost:80           0.0.0.0:0              LISTENING", "  TCP    0.0.0.0", "  TCP    0.0.0.0:80", "  TCP    0.0.0.0:80             0.0.0.0:0", "  TCP    0.0.0.0:http           0.0.0.0:0              LISTENING", "  SCTP   0.0.0.0:80             0.0.0.0:0              LISTENING", "garbage"]) {
      expect([row, listeningPorts(windows + "\r\n" + row, "win32")]).toEqual([row, null]);
    }
    expect(listeningPorts(linux + "\n   3: 0200007F:2774 00000000:0000 0A" + rest, "linux")!.size).toBe(2);
    if (process.platform === "linux") for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) if (existsSync(file)) expect(listeningPorts(readFileSync(file, "utf8"), "linux")).not.toBeNull();
    expect(listeningPorts(linux + "\n", "linux")!.size).toBe(2);
    expect(listeningPorts(windows + "\r\n\r\n", "win32")!.size).toBe(3);
    // The kernel leaves the last five columns out for a half-open and for an ending connection, and for no other.
    for (let state = 1; state <= 13; state += 1) {
      const code = state.toString(16).toUpperCase().padStart(2, "0");
      const short = "   3: 0200007F:270F 0100007F:0001 " + code + " 00000000:00000000 00:00000000 00000000  1000        0 1 1 0000000000000000";
      expect([code, listeningPorts(linux + "\n" + short, "linux") !== null]).toEqual([code, ["03", "05", "06"].includes(code)]);
      expect([code, listeningPorts(linux + "\n" + short + " 100 0 0 10 0", "linux")?.has(9999)]).toEqual([code, code === "0A"]);
    }
    // Rows as they really look: a connection that ends has no timers, a link-local address has a zone, a state can be two words.
    expect(listeningPorts(linux + "\n   3: 0200007F:2774 0100007F:A001 06 00000000:00000000 03:00000A2B 00000000     0        0 0 3 0000000000000000" + " ".repeat(20), "linux")!.size).toBe(2);
    expect(listeningPorts(windows + "\r\n  TCP    [fe80::1%5]:5040       [fe80::2%5]:80         FIN WARTEN  ", "win32")!.size).toBe(3);
  });

  test("an address that is no text cannot be checked", async () => {
    for (const hostname of [17, null, {}, true]) for (const file of ["config.json", "runtime-port.json"]) {
      begin("vacant");
      inHome(file, { ...(file === "config.json" ? {} : gone()), port: 1, hostname });
      const result = await run();
      expect([file, hostname, result]).toMatchObject([file, hostname, { code: 75, outcome: "runtime-not-stopped" }]);
      expect(result.message).toContain(join(fx.home, file));
    }
  });

  test("the port of the service counts, on every address, although the configuration names another one", async () => {
    const state = { version: 2, codexHome: "/c", opencodexHome: "/o", backend: "scheduler", bunPath: "/b/bun" };
    for (const host of ["127.0.0.1", ...(process.platform === "linux" ? ["127.0.0.2"] : [])]) {
      const port = await listen(host);
      const cases: [string, Partial<SelectorOptions>, unknown][] = [
        ["the launch line", { port }, undefined], ["the launch line, next to an older record", { port }, { ...state, listenPort: 1 }],
        ["the record, in a repair by hand", { mode: "repair" }, { ...state, listenPort: port }], ["the record, next to the launch line", { port: 1 }, { ...state, listenPort: port }],
        ["a service whose port nobody recorded", { mode: "repair" }, state], ["a damaged record", {}, "{"], ["a record with a wrong port", {}, { ...state, listenPort: 0 }],
      ];
      for (const [name, options, record] of cases) {
        begin("vacant");
        if (record) inHome("service-state.json", record);
        const before = picture();
        expect([host, name, await run(options)]).toMatchObject([host, name, { code: 75, outcome: "runtime-not-stopped" }]);
        expect(picture()).toEqual(before);
      }
    }
    // A free port, a service whose definition names its port, and a record of who owns the runtime without any service.
    for (const [options, record] of [[{ mode: "repair" }, { ...state, listenPort: 1 }], [{ port: 1 }, state], [{ mode: "repair" }, { ...state, bunPath: undefined }]] as const) {
      begin("vacant");
      inHome("service-state.json", record);
      expect([options, record, (await run(options)).outcome]).toEqual([options, record, "restored"]);
    }
  });

  test("a configured port that names none cannot be checked, with or without a record", async () => {
    // Port 0 lets the system choose, so a proxy that did not publish its record yet can be anywhere.
    await listen();
    for (const configured of [0, "10100", 65_536, null]) for (const record of [undefined, { ...gone(), port: 1 }]) {
      begin("vacant");
      inHome("config.json", { port: configured });
      if (record) inHome("runtime-port.json", record);
      const before = picture();
      const result = await run();
      expect([configured, result]).toMatchObject([configured, { code: 75, outcome: "runtime-not-stopped" }]);
      expect(result.message).toContain("names no port that can be checked");
      expect(picture()).toEqual(before);
    }
  });

  test("no file time clears a PID that is in use, because clocks are set", async () => {
    const now = Date.now() / 1000;
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      for (const pid of [process.pid, child.pid!]) for (const pidTime of [1, now - 3600, now, now + 3600]) for (const recordTime of [undefined, pidTime, pidTime + 5]) {
        begin("vacant");
        inHome("ocx.pid", String(pid));
        utimesSync(join(fx.home, "ocx.pid"), pidTime, pidTime);
        if (recordTime !== undefined) {
          // The record of an earlier process that had the same number.
          const record = gone();
          inHome("runtime-port.json", { ...record, port: 1, ...(process.platform === "linux" ? { pid, startTime: record.startTime!.replace(/\d+$/, "7") } : {}) });
          utimesSync(join(fx.home, "runtime-port.json"), recordTime, recordTime);
        }
        const result = await run();
        expect([pid, pidTime, recordTime, result]).toMatchObject([pid, pidTime, recordTime, { code: 75, outcome: "runtime-not-stopped" }]);
        expect(result.message).toContain("If that is another program, delete " + join(fx.home, "ocx.pid"));
      }
      // The file is gone, as the message asks.
      rmSync(join(fx.home, "ocx.pid"));
      expect((await run()).outcome).toBe("restored");
    } finally { child.kill("SIGKILL"); }
  }, 60_000);

  test("what a crash or a power loss leaves behind does not stand in the way", async () => {
    const port = await listen();
    const remains: [string, () => void][] = [
      ["nothing recorded", () => {}],
      ["dead process", () => { const record = gone(); inHome("runtime-port.json", { ...record, port: 1 }); inHome("ocx.pid", String(record.pid)); }],
      ...(process.platform === "win32" ? [] : [["linked configuration", () => {
        renameSync(join(fx.home, "config.json"), join(fx.base, "settings.json"));
        symlinkSync(join(fx.base, "settings.json"), join(fx.home, "config.json"));
      }] as [string, () => void]]),
      ...(process.platform === "linux" ? [["PID that another process has now", () => {
        inHome("runtime-port.json", { ...self(), port: 1, startTime: selfStartIdentity()!.replace(/\d+$/, "7") });
      }] as [string, () => void]] : []),
    ];
    for (const [slot, prepareRollback] of situations) for (const [name, leave] of remains) {
      begin(slot);
      leave();
      expect([slot, name, await run({ prepareRollback })]).toMatchObject([slot, name, { code: 0, outcome: "restored" }]);
      expect(fx.version()).toBe("1.0.0");
    }
    // Neither a listener nor a process matters for an interrupted swap: its new version never ran.
    begin("vacant");
    fx.writeJournal();
    inHome("config.json", { port });
    inHome("ocx.pid", String(process.pid));
    expect((await run()).outcome).toBe("restored");
  }, 60_000);

  test("the hook can stop what the evidence of an earlier owner missed", async () => {
    begin("vacant");
    inHome("ocx.pid", String(process.pid));
    const prepareRollback: PrepareRollback = () => { rmSync(join(fx.home, "ocx.pid")); return { ok: true }; };
    expect((await run({ prepareRollback })).outcome).toBe("restored");
  });
});

describe("an occupied slot", () => {
  test("a complete new version goes on trial and its start is recorded", async () => {
    for (const [index, phase] of ["activating", "swapped", "probation"].entries()) {
      fx.writeJournal({ phase });
      expect(await run({ startId: startId + index })).toMatchObject({ code: 0, outcome: "starting-new-version" });
      expect(fx.readJournal()).toMatchObject({ phase: "probation", newVersionStarted: true, startFailures: 0, startAttempts: [{ id: startId + index, slot: "new" }] });
      expect(fx.version()).toBe("2.0.0");
    }
  });

  test("a version somebody installed by hand cancels the update and stays", async () => {
    fx.slot("vacant");
    writeTree(fx.live, "3.0.0");
    for (const phase of ["activating", "swapped", "probation", "rolling_back"]) {
      fx.writeJournal({ phase });
      const folders = picture().folders;
      expect(await run({ prepareRollback: hook() })).toMatchObject({ code: 0, outcome: "cancelled" });
      expect(fx.readJournal()).toMatchObject({ phase: "cancelled", reason: "external-install-detected" });
      expect(picture().folders).toEqual(folders);
    }
  });

  test("the previous version in place wins over a journal that says swapped", async () => {
    fx.slot("old");
    fx.writeJournal({ phase: "swapped" });
    expect(await run()).toMatchObject({ code: 0, outcome: "cancelled" });
    expect(fx.readJournal().reason).toBe("previous-version-in-place");
  });

  test("a finished rollback closes only with evidence or a hook", async () => {
    fx.slot("old");
    fx.writeJournal({ phase: "rolling_back", step: "parked" });
    expect(await run()).toMatchObject({ code: 75, outcome: "rollback-unproven" });
    expect(fx.readJournal().revision).toBe(3);
    expect(await run({ prepareRollback: hook() })).toMatchObject({ code: 0, outcome: "closed" });
    fx.writeJournal({ phase: "rolling_back", step: "before-park", rollbackPrepared: 1 });
    expect((await run()).outcome).toBe("rollback-unproven");
    // Without a parked folder the slot was empty before.
    fx.writeJournal({ phase: "rolling_back", step: "parked", rollbackPrepared: 1 });
    expect((await run()).outcome).toBe("closed");
  });

  test("nothing that could still run is moved without the hook", async () => {
    fx.writeJournal({ phase: "rolling_back", step: "before-park", rollbackPrepared: 1 });
    let before = picture();
    expect(await run()).toMatchObject({ code: 0, outcome: "rollback-deferred" });
    expect(picture().folders).toEqual(before.folders);
    expect(fx.readJournal()).toMatchObject({ phase: "rolling_back", step: "before-park", revision: 4 });
    // activation-journal.mjs takes a record with null there for a damaged one.
    expect("rollbackPrepared" in fx.readJournal()).toBe(false);
    before = picture();
    expect(await run()).toMatchObject({ code: 0, outcome: "rollback-deferred" });
    expect(picture()).toEqual(before);
    rmSync(join(fx.live, "src", "cli", "index.ts"));
    fx.writeJournal({ phase: "swapped" });
    before = picture();
    expect((await run()).outcome).toBe("rollback-deferred");
    expect((await run({ prepareRollback: () => { throw new Error("no lease"); } })).outcome).toBe("rollback-deferred");
    expect((await run({ prepareRollback: hook([], false) })).outcome).toBe("rollback-deferred");
    expect(picture()).toEqual(before);
  });

  test("with the hook the failed version is parked and the lease is released afterwards", async () => {
    fx.writeJournal({ phase: "rolling_back", step: "restore-files" });
    const events: string[] = [];
    const prepareRollback: PrepareRollback = request => {
      expect(request.home).toBe(fx.home);
      expect(fx.version()).toBe("2.0.0");
      return { ok: true, release: () => { events.push("released with " + fx.version()); } };
    };
    expect(await run({ prepareRollback })).toMatchObject({ code: 0, outcome: "restored" });
    expect(events).toEqual(["released with 1.0.0"]);
    expect(fx.version(fx.failed)).toBe("2.0.0");
    expect(fx.readJournal()).toMatchObject({ phase: "closed", parkedDir: fx.failed, heldVersions: ["2.0.0"] });
  });

  test("the new version stays when the previous one is unusable or the parking name is taken", async () => {
    fx.writeJournal({ phase: "rolling_back" });
    mkdirSync(fx.failed);
    const events: string[] = [];
    expect((await run({ prepareRollback: hook(events) })).outcome).toBe("rollback-deferred");
    rmSync(fx.failed, { recursive: true });
    rmSync(join(fx.previous, "node_modules", "zod"), { recursive: true });
    expect((await run({ prepareRollback: hook(events) })).outcome).toBe("rollback-deferred");
    expect(events).toEqual([]);
    expect(fx.version()).toBe("2.0.0");
  });

  test("a failed second rename puts the new version back", async () => {
    fx.writeJournal({ phase: "rolling_back" });
    const rename = (from: string, to: string) => {
      if (from === fx.previous) throw Object.assign(new Error("fixture"), { code: "EXDEV" });
      renameSync(from, to);
    };
    expect(await run({ prepareRollback: hook(), io: { rename } })).toMatchObject({ code: 75, outcome: "rollback-proof-open", error: { code: "EXDEV" } });
    expect([fx.version(), fx.version(fx.previous)]).toEqual(["2.0.0", "1.0.0"]);
  });

  test("the journal names every move before it happens", async () => {
    fx.writeJournal({ phase: "rolling_back" });
    const steps: unknown[] = [];
    const rename = (from: string, to: string) => {
      const { phase, step, owner, rollbackPrepared } = fx.readJournal();
      steps.push([phase, step, owner.pid === process.pid, rollbackPrepared === owner.epoch, basename(to)]);
      renameSync(from, to);
    };
    await run({ prepareRollback: hook(), io: { rename } });
    expect(steps).toEqual([["rolling_back", "before-park", true, true, basename(fx.failed)], ["rolling_back", "parked", true, true, "opencodex"]]);
  });

  test("folders that change while the hook works are not moved", async () => {
    const replace = (path: string, version: string) => { if (existsSync(path)) renameSync(path, path + "-aside"); writeTree(path, version); };
    const changes: [string, () => void][] = [
      ["another version is installed", () => replace(fx.live, "3.0.0")],
      ["the new version is installed again", () => replace(fx.live, "2.0.0")],
      ["the previous version loses its Bun", () => truncateSync(join(fx.previous, "node_modules", "bun", "bin", "bun.exe"), 5)],
      ["the previous version is replaced", () => replace(fx.previous, "1.0.0")],
    ];
    for (const slot of ["new", "vacant"] as const) for (const [name, change] of changes) {
      fx.cleanup();
      fx = createSelectorFixture();
      fx.slot(slot);
      fx.writeJournal({ phase: "rolling_back" });
      let after: ReturnType<typeof picture> | undefined;
      const result = await run({ prepareRollback: () => { change(); after = picture(); return { ok: true }; } });
      expect([slot, name, result]).toMatchObject([slot, name, { code: 0, error: { code: "ESELECTORCHANGED" } }]);
      expect(picture()).toEqual(after!);
    }
  });

  test("a journal that moved on while the hook worked stops the rollback before any move", async () => {
    fx.writeJournal({ phase: "rolling_back" });
    const prepareRollback: PrepareRollback = () => { fx.writeJournal({ phase: "rolling_back", revision: 9 }); return { ok: true }; };
    expect(await run({ prepareRollback })).toMatchObject({ code: 0, outcome: "failed", error: { code: "ESELECTORCAS" } });
    expect(fx.readJournal().revision).toBe(9);
    expect([fx.version(), fx.version(fx.previous), existsSync(fx.failed)]).toEqual(["2.0.0", "1.0.0", false]);
  });
});

describe("records that must stay untouched", () => {
  const cases: [string, (text: string) => string | null][] = [
    ["unknown kind", text => text.replace('"kind":"update"', '"kind":"engine"')],
    ["unknown schema", text => text.replace('"schema":1', '"schema":2')],
    ["unknown phase", text => text.replace('"phase":"activating"', '"phase":"teleporting"')],
    ["malformed JSON", text => text.slice(0, -10)],
    ["no journal", () => null],
    ...["closed", "cancelled", "committed", "pre_snapshot", "pre_spawn", "installed_pending_verification", "verified_committed", "staged"].map((phase): [string, (text: string) => string] =>
      [phase, text => text.replace('"phase":"activating"', '"phase":"' + phase + '"')]),
  ];
  for (const [name, change] of cases) {
    test(name + ": a missing or broken installation is not replaced", async () => {
      const text = change(fx.writeJournal());
      if (text === null) rmSync(fx.journalPath); else writeFileSync(fx.journalPath, text);
      truncateSync(join(fx.live, "node_modules", "bun", "bin", "bun.exe"), 0);
      for (const slot of ["new", "vacant"] as const) {
        fx.slot(slot);
        const before = picture();
        expect((await run({ actOnStartFailures: true, startId, prepareRollback: hook() })).code).toBe(0);
        expect(picture()).toEqual(before);
      }
    });
  }

  test("a journal of another installation, or no known installation", async () => {
    fx.slot("vacant");
    fx.writeJournal();
    const before = picture();
    expect((await run({ root: join(fx.scope, "other") })).outcome).toBe("other-installation");
    expect((await run({ root: undefined })).outcome).toBe("other-installation");
    expect(picture()).toEqual(before);
  });

  test("a previous version recorded outside its folder beside the installation", async () => {
    fx.slot("vacant");
    const outside = join(fx.base, "elsewhere");
    writeTree(outside, "1.0.0");
    for (const root of [outside, join(fx.scope, "unrelated"), join(fx.scope, ".ocx-lkg-1", "a", "b")]) {
      fx.writeJournal({ from: { ...fx.from, root } });
      const before = picture();
      expect(await run()).toMatchObject({ code: 0, outcome: "failed" });
      expect(picture()).toEqual(before);
    }
  });

  test.skipIf(process.platform === "win32")("a parent folder everybody can write to needs the sticky bit, whoever of root and this user owns it", async () => {
    // base is the parent of both the home and the npm prefix, and belongs to the user of this test.
    for (const [mode, outcome] of [["0777", "failed"], ["1777", "restored"], ["0775", "restored"]] as const) {
      fx.cleanup();
      fx = createSelectorFixture();
      fx.slot("vacant");
      fx.writeJournal();
      Bun.spawnSync(["chmod", mode, fx.base]);
      expect([mode, (await run()).outcome]).toEqual([mode, outcome]);
    }
    // The sticky bit protects what is in a folder. The folder that changes itself must not be open to everybody.
    for (const folder of ["update", "scope"] as const) {
      fx.cleanup();
      fx = createSelectorFixture();
      fx.slot("vacant");
      fx.writeJournal();
      Bun.spawnSync(["chmod", "1777", fx[folder]]);
      expect([folder, await run()]).toMatchObject([folder, { code: 0, error: { code: "ESELECTOROWNER" } }]);
    }
  });

  test("a linked home is the folder it leads to, for the lock of every other owner as well", async () => {
    const link = join(fx.base, "linked-home");
    symlinkSync(fx.home, link, linkType);
    fx.slot("vacant");
    fx.writeJournal();
    let home: unknown;
    const rename = (from: string, to: string) => { home = JSON.parse(readFileSync(join(fx.update, "journal.lock"), "utf8")).home; renameSync(from, to); };
    expect((await run({ home: link, io: { rename } })).outcome).toBe("restored");
    expect(home).toBe(fx.home);
    // A link below the home is still refused.
    const real = join(fx.base, "real-update");
    renameSync(fx.update, real);
    symlinkSync(real, fx.update, linkType);
    expect(await run({ home: link })).toMatchObject({ code: 0, error: { code: "ESELECTORLINK" } });
  });

  test("links in place of the update folder, the journal, the slot or the previous version", async () => {
    fx.slot("vacant");
    fx.writeJournal();
    const swapForLink = async (path: string) => {
      const real = path + ".real";
      renameSync(path, real);
      symlinkSync(real, path, path === fx.journalPath ? "file" : linkType);
      const before = readFileSync(path === fx.update ? join(real, "journal.json") : path === fx.journalPath ? real : fx.journalPath, "utf8");
      expect(await run()).toMatchObject({ code: 0, outcome: "failed", error: { code: "ESELECTORLINK" } });
      expect(readFileSync(path === fx.update ? join(real, "journal.json") : path === fx.journalPath ? real : fx.journalPath, "utf8")).toBe(before);
      expect(existsSync(fx.live)).toBe(false);
      rmSync(path);
      renameSync(real, path);
    };
    await swapForLink(fx.update);
    if (process.platform !== "win32") await swapForLink(fx.journalPath);
    await swapForLink(fx.previous);
    await swapForLink(fx.scope);
    symlinkSync(fx.previous, fx.live, linkType);
    expect(await run()).toMatchObject({ code: 0, outcome: "failed" });
    expect(fx.version(fx.previous)).toBe("1.0.0");
  });

  test.skipIf(process.platform === "win32")("a folder that anybody may write to", async () => {
    fx.slot("vacant");
    fx.writeJournal();
    Bun.spawnSync(["chmod", "777", fx.scope]);
    expect(await run()).toMatchObject({ code: 0, outcome: "failed" });
    expect(fx.version(fx.previous)).toBe("1.0.0");
    Bun.spawnSync(["chmod", "775", fx.scope]);
    expect((await run()).outcome).toBe("restored");
  });
});

describe("a full disk and failing syncs", () => {
  const full = () => { throw Object.assign(new Error("fixture"), { code: "ENOSPC" }); };
  for (const [name, io] of [["write", { write: full }], ["fsync", { fsync: full }]] as const) {
    test("a failed " + name + " moves no folder, and the next start continues", async () => {
      fx.slot("vacant");
      fx.writeJournal();
      const before = picture();
      expect(await run({ io })).toMatchObject({ code: 0, outcome: "failed" });
      expect(picture()).toEqual(before);
      expect(readdirSync(fx.update)).toEqual(["journal.json"]);
      expect((await run()).outcome).toBe("restored");
    });
  }

  for (const [name, slot] of [["write", "new"], ["fsync", "new"], ["write", "vacant"], ["fsync", "vacant"]] as const) test("a disk that fills up at any " + name + " with the " + slot + " slot never empties it, and the next run finishes", async () => {
    fx.cleanup();
    let finished = false;
    for (let allowed = 0; !finished; allowed += 1) {
      fx = createSelectorFixture();
      fx.slot(slot);
      fx.writeJournal({ phase: "rolling_back" });
      const folders = picture().folders;
      let calls = 0, moves = 0;
      const limited = () => { if (calls++ >= allowed) full(); };
      const io = {
        write: (fd: number, text: string) => { if (name === "write") limited(); writeFileSync(fd, text); },
        fsync: (fd: number) => { if (name === "fsync") limited(); fsyncSync(fd); },
        rename: (from: string, to: string) => { moves += 1; renameSync(from, to); },
      };
      const result = await run({ prepareRollback: hook(), io });
      const left = fx.readJournal();
      const proofStands = fx.version() === "2.0.0" && left.phase === "rolling_back" && left.owner !== undefined && left.rollbackPrepared === left.owner.epoch;
      expect([allowed, result.code]).toEqual([allowed, proofStands ? 75 : 0]);
      finished = result.outcome === "restored";
      if (moves === 0) expect(picture().folders).toEqual(folders);
      if (slot === "new" || moves > 0) expect(fx.version()).not.toBeNull();
      // Both runs share this process. In reality the first owner has ended by the time of the next start.
      const journal = fx.readJournal();
      fx.writeJournal({ ...journal, ...(journal.owner ? { owner: { ...journal.owner, pid: deadPid(), startId: null } } : {}) });
      const next = await run({ prepareRollback: hook() });
      expect(["restored", "closed", "nothing-to-do"]).toContain(next.outcome);
      expect([fx.version(), fx.version(fx.failed), fx.readJournal().phase]).toEqual(["1.0.0", slot === "new" ? "2.0.0" : null, "closed"]);
      fx.cleanup();
    }
    fx = createSelectorFixture();
  }, 30_000);

  test("a selector out of time changes nothing", async () => {
    fx.slot("vacant");
    fx.writeJournal();
    const before = picture();
    expect((await run({ budgetMs: -1 })).code).toBe(0);
    expect(picture()).toEqual(before);
  });
});

describe("another owner", () => {
  test("looks up the start of each process once, because on Windows that takes a PowerShell", async () => {
    // An hour later on Windows, where less than a millisecond is no difference.
    const other = selfStartIdentity()?.replace(/\d+$/, value => String(BigInt(value) + (process.platform === "win32" ? 36_000_000_000n : 5n))) ?? null;
    if (other === null) return console.warn("NOT TESTED: no start identity here");
    // The PID of the dead owner belongs to a living process by now.
    const reused = { pid: process.ppid, startId: other, ownerScope: ownerScope() };
    fx.slot("vacant");
    fx.writeJournal({ phase: "rolling_back", step: "parked", rollbackPrepared: 1, owner: { ...reused, epoch: 1 } });
    writeFileSync(join(fx.update, "journal.lock"), JSON.stringify({ schema: 1, kind: "update", home: fx.home, ...reused, token: randomUUID(), acquiredAt: 1, expiresAt: 2 }));
    const looked: number[] = [];
    const startIdentity = (pid: number) => { looked.push(pid); return selfStartIdentity(); };
    expect((await run({ io: { startIdentity } })).outcome).toBe("restored");
    expect(looked.sort()).toEqual([process.pid, process.ppid].sort());
  });

  test("a start identity in no exact format is looked up again, because the PID can be in use by now", async () => {
    for (const startId of ["yesterday", "", "linux:1", null]) {
      fx.cleanup();
      fx = createSelectorFixture();
      fx.slot("vacant");
      const numbers = { pid: deadPid(), ownerScope: ownerScope() };
      fx.writeJournal({ phase: "rolling_back", step: "parked", rollbackPrepared: 1, owner: { ...numbers, startId, epoch: 1 } });
      writeFileSync(join(fx.home, "runtime-port.json"), JSON.stringify({ ...numbers, port: 1, ...(startId === null ? {} : { startTime: startId }) }));
      // The dead owner had this PID, and a proxy gets it while the folders are looked at.
      let taken = false;
      const kill = () => { if (!taken) throw Object.assign(new Error("fixture"), { code: "ESRCH" }); return true; };
      const write = (fd: number, text: string) => { taken = true; writeFileSync(fd, text); };
      // Already the second look at the owner, with the lock taken, finds the PID in use.
      expect([startId, (await run({ io: { kill, write } })).outcome]).toEqual([startId, "owner-alive"]);
      expect(fx.version()).toBeNull();
    }
  });

  test("the same PID and start in another PID space is another process", async () => {
    // The dead owner is judged first. The lock has its numbers, but belongs to a container that cannot be seen from here.
    const numbers = { pid: deadPid(), startId: selfStartIdentity() };
    if (!numbers.startId) return console.warn("NOT TESTED: no start identity here");
    fx.slot("vacant");
    fx.writeJournal({ owner: { ...numbers, ownerScope: ownerScope(), epoch: 1 } });
    const lock = join(fx.update, "journal.lock");
    writeFileSync(lock, JSON.stringify({ schema: 1, kind: "update", home: fx.home, ...numbers, ownerScope: { ...ownerScope(), host: "f".repeat(32) }, token: randomUUID(), acquiredAt: 1, expiresAt: 2 }));
    const before = readFileSync(lock, "utf8");
    expect((await run({ budgetMs: process.platform === "win32" ? 17_000 : 300 })).outcome).toBe("lock-busy");
    expect([readFileSync(lock, "utf8"), fx.version()]).toEqual([before, null]);
  });

  test("a live owner only gets the start recorded", async () => {
    fx.slot("vacant");
    fx.writeJournal({ phase: "rolling_back", rollbackPrepared: 1, owner: liveOwner() });
    const folders = picture().folders;
    const events: string[] = [];
    expect(await run({ startId, prepareRollback: hook(events), actOnStartFailures: true })).toMatchObject({ code: 0, outcome: "owner-alive" });
    expect(events).toEqual([]);
    expect(picture().folders).toEqual(folders);
    expect(fx.readJournal()).toMatchObject({ phase: "rolling_back", revision: 4, startAttempts: [{ id: startId, slot: "vacant" }] });
  });

  test("a start before the swap does not count as a start of the new version", async () => {
    fx.slot("vacant");
    fx.writeJournal({ owner: liveOwner() });
    await run({ startId });
    expect(fx.readJournal().newVersionStarted).toBeUndefined();
    fx.writeJournal({ ...fx.readJournal(), owner: deadOwner() });
    expect((await run()).outcome).toBe("restored");
  });

  test("an unreadable owner and one from another PID space count as alive", async () => {
    fx.slot("vacant");
    const foreign = { ...ownerScope(), host: "f".repeat(32) };
    for (const owner of [null, { pid: 0 }, { pid: "x" }, { ...deadOwner(), ownerScope: foreign }]) {
      fx.writeJournal({ owner });
      expect((await run()).outcome).toBe("owner-alive");
      expect(fx.version()).toBeNull();
    }
    fx.writeJournal({ owner: deadOwner() });
    expect((await run({ io: { kill: () => { throw Object.assign(new Error("fixture"), { code: "EPERM" }); }, startIdentity: () => undefined } })).outcome).toBe("owner-alive");
  });

  test.skipIf(process.platform !== "linux")("a reused PID and an earlier boot are proof that the owner is gone", async () => {
    const own = selfStartIdentity()!;
    for (const recorded of [own.replace(/\d+$/, "1"), "linux:00000000-0000-4000-8000-000000000000:5"]) {
      fx.cleanup();
      fx = createSelectorFixture();
      fx.slot("vacant");
      fx.writeJournal({ owner: { pid: process.pid, startId: recorded, epoch: 1 } });
      expect((await run()).outcome).toBe("restored");
    }
  });

  test("a repair tells who is still working and changes nothing", async () => {
    fx.slot("vacant");
    fx.writeJournal({ owner: liveOwner() });
    const before = picture();
    const result = await run({ mode: "repair", root: undefined });
    expect(result.outcome).toBe("owner-alive");
    expect(result.message).toContain("PID " + process.pid);
    expect(picture()).toEqual(before);
  });
});

describe("an unfinished state restore", () => {
  for (const state of ["in-progress", "failed"] as const) for (const slot of ["new", "old", "vacant"] as const) {
    test(state + " with the " + slot + " slot starts nothing and changes nothing", async () => {
      fx.slot(slot);
      fx.writeJournal({ phase: "rolling_back", step: "restore-state", snapshot: fx.writeSnapshot(state) });
      const before = picture();
      expect(await run()).toMatchObject({ code: 75, outcome: "state-restore-unfinished" });
      expect(picture()).toEqual(before);
    });
  }

  test("a record that this version does not know lets nothing start over an unfinished restore", async () => {
    for (const slot of ["new", "vacant"] as const) for (const change of [{ schema: 2 }, { kind: "engine" }, { phase: "later" }]) for (const state of ["in-progress", "failed", "restored"] as const) {
      fx.cleanup();
      fx = createSelectorFixture();
      fx.slot(slot);
      fx.writeJournal({ phase: "rolling_back", snapshot: fx.writeSnapshot(state), ...change });
      const before = picture();
      expect([slot, change, state, await run()]).toMatchObject([slot, change, state, state === "restored" ? { code: 0, outcome: "no-journal" } : { code: 75, outcome: "state-restore-unfinished" }]);
      expect(picture()).toEqual(before);
    }
    // The launcher refuses such a start itself and says what to do.
    fx.cleanup();
    fx = createSelectorFixture();
    mkdirSync(join(fx.live, "src", "update"), { recursive: true });
    writeFileSync(join(fx.live, "src", "update", "launcher-update-flow.mjs"), "export {};\n");
    fx.writeJournal({ schema: 2, snapshot: fx.writeSnapshot("in-progress") });
    expect(await run({ launcher: join(fx.live, "bin", "ocx.mjs") })).toMatchObject({ code: 0, outcome: "no-journal" });
    // The ocx of another installation, the shim of a version manager, or one that is gone need not know this rule.
    const another = join(fx.base, "another"), shim = join(fx.base, "ocx");
    writeTree(another, "1.0.0");
    writeFileSync(shim, "#!/bin/sh\n");
    for (const launcher of [join(another, "bin", "ocx.mjs"), shim, join(fx.base, "gone"), undefined]) expect([launcher, (await run({ launcher })).code]).toEqual([launcher, 75]);
    if (process.platform !== "win32") {
      // npm puts a link on the PATH.
      const link = join(fx.base, "linked-ocx");
      symlinkSync(join(fx.live, "bin", "ocx.mjs"), link);
      expect((await run({ launcher: link })).code).toBe(0);
    }
  });

  test("without a hook not even the lock of a dead owner is touched", async () => {
    const files = () => readdirSync(fx.home, { recursive: true }).map(String).sort().map(name => [name, statSync(join(fx.home, name)).isFile() ? readFileSync(join(fx.home, name), "utf8") : null]);
    for (const slot of ["new", "old", "vacant"] as const) for (const state of ["in-progress", "failed"] as const) for (const fields of [{}, { owner: deadOwner() }]) {
      fx.cleanup();
      fx = createSelectorFixture();
      fx.slot(slot);
      fx.writeJournal({ phase: "rolling_back", step: "restore-state", snapshot: fx.writeSnapshot(state), ...fields });
      fx.writeDeadLock();
      const before = files(), writes: string[] = [];
      const io = { write: (fd: number, text: string) => { writes.push(text); writeFileSync(fd, text); } };
      expect([slot, state, await run({ startId, io })]).toMatchObject([slot, state, { code: 75, outcome: "state-restore-unfinished" }]);
      expect(writes).toEqual([]);
      expect(files()).toEqual(before);
    }
  });

  test("it belongs to the home, so nothing starts over it whichever update the record names, or without a record", async () => {
    const records: [string, () => void][] = [
      ["no record", () => {}],
      ["a finished update", () => fx.writeJournal({ phase: "closed" })],
      ["a cancelled update", () => fx.writeJournal({ phase: "cancelled" })],
      ["an update that needs help", () => fx.writeJournal({ phase: "recovery_required" })],
      ["another installation", () => fx.writeJournal({ phase: "probation", to: { ...fx.to, root: join(fx.base, "elsewhere", "opencodex") } })],
      ["another package manager", () => fx.writeJournal({ phase: "probation", manager: "pnpm" })],
      ["an open update without a snapshot", () => fx.writeJournal({ phase: "probation" })],
      ["a record that is a folder", () => mkdirSync(fx.journalPath, { recursive: true })],
    ];
    for (const [name, write] of records) for (const state of ["in-progress", "failed", "restored"] as const) {
      fx.cleanup();
      fx = createSelectorFixture();
      fx.writeSnapshot(state);
      write();
      const before = picture();
      let holds = 0;
      const result = await run({ startId: "start-id-0", onHold: () => { holds += 1; } });
      if (state === "restored") expect([name, state, result.code]).toEqual([name, state, 0]);
      else {
        expect([name, state, result]).toMatchObject([name, state, { code: 75, outcome: "state-restore-unfinished", message: expect.stringContaining("backups") }]);
        expect(holds).toBeGreaterThan(0);
        expect(picture()).toEqual(before);
      }
    }
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("folders that cannot be read do not let a start through", async () => {
    for (const hidden of [["src", "update"], ["src"], ["bin"], []]) for (const journal of [undefined, { phase: "closed" }, { phase: "rolling_back" }]) for (const own of [true, false]) {
      fx.cleanup();
      fx = createSelectorFixture();
      const recovery = join(fx.live, "src", "update"), another = join(fx.base, "another", "bin");
      for (const folder of [recovery, another]) mkdirSync(folder, { recursive: true });
      writeFileSync(join(recovery, "launcher-update-flow.mjs"), "export {};\n");
      writeFileSync(join(another, "ocx.mjs"), "// launcher\n");
      const snapshot = fx.writeSnapshot("in-progress");
      if (journal) fx.writeJournal({ ...journal, snapshot });
      const closed = join(fx.live, ...hidden);
      chmodSync(closed, 0);
      try {
        const launcher = join(own ? join(fx.live, "bin") : another, "ocx.mjs");
        expect([hidden, journal, own, (await run({ launcher, budgetMs: 300 })).code]).toEqual([hidden, journal, own, 75]);
      } finally { chmodSync(closed, 0o755); }
    }
  });

  test("the hook finishes the restore before any folder moves", async () => {
    const snapshot = fx.writeSnapshot("in-progress");
    fx.writeJournal({ phase: "rolling_back", step: "restore-state", snapshot });
    const calls: unknown[] = [];
    const prepareRollback: PrepareRollback = ({ reason, snapshotDir }) => {
      calls.push([reason, snapshotDir, fx.version()]);
      fx.writeSnapshot("restored");
      return { ok: true };
    };
    expect((await run({ prepareRollback })).outcome).toBe("restored");
    expect(calls).toEqual([["state-restore-interrupted", join(fx.home, "backups", "update-" + fx.attempt), "2.0.0"]]);
    expect(fx.version()).toBe("1.0.0");
  });

  test("a hook that claims success while the fence is still open is not believed", async () => {
    fx.writeJournal({ phase: "rolling_back", snapshot: fx.writeSnapshot("failed") });
    expect((await run({ prepareRollback: hook() })).code).toBe(75);
    expect(fx.version()).toBe("2.0.0");
  });

  test("with a live owner the start waits for the restore, up to the limit", async () => {
    fx.writeJournal({ phase: "rolling_back", owner: liveOwner(), snapshot: fx.writeSnapshot("in-progress") });
    expect(await run({ budgetMs: 300 })).toMatchObject({ code: 75, outcome: "state-restore-unfinished" });
    // The restore ends while the start waits, and the owner may even have closed the update by then.
    for (const phase of ["rolling_back", "closed"]) {
      fx.writeJournal({ phase: "rolling_back", owner: liveOwner(), snapshot: fx.writeSnapshot("in-progress") });
      let pauses = 0;
      const pause = () => { if (++pauses === 3) { fx.writeSnapshot("restored"); fx.writeJournal({ ...fx.readJournal(), phase }); } };
      expect(await run({ io: { pause } })).toMatchObject({ code: 0, outcome: "owner-alive" });
      expect(pauses).toBe(3);
    }
  });

  test.skipIf(process.platform === "win32")("a standing proof counts for every spelling of the installation folder", async () => {
    const alias = join(fx.base, "alias");
    symlinkSync(fx.live, alias);
    const full = { write: () => { throw Object.assign(new Error("fixture"), { code: "ENOSPC" }); } };
    for (const root of [fx.live, alias]) {
      fx.writeJournal({ phase: "rolling_back", step: "package-kept", snapshot: fx.writeSnapshot("restored") });
      expect([root, await run({ root, io: full })]).toMatchObject([root, { code: 75, outcome: "rollback-proof-open" }]);
    }
  });

  test("neither an owner that appears while the lock is taken nor an error lets the start through", async () => {
    const snapshot = fx.writeSnapshot("in-progress");
    fx.writeJournal({ phase: "rolling_back" });
    const io = { write: (fd: number, text: string) => { writeFileSync(fd, text); if (text.includes('"acquiredAt"')) fx.writeJournal({ phase: "rolling_back", snapshot, owner: liveOwner() }); } };
    expect(await run({ io, budgetMs: 300 })).toMatchObject({ code: 75, outcome: "state-restore-unfinished" });
    fx.writeJournal({ phase: "rolling_back", snapshot });
    const broken = { write: () => { throw Object.assign(new Error("fixture"), { code: "ENOSPC" }); } };
    // Only a run with a hook takes the lock here.
    expect(await run({ io: broken, budgetMs: 300, prepareRollback: hook() })).toMatchObject({ code: 75, error: { code: "ENOSPC" } });
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a restore in a folder that cannot be opened starts and moves nothing", async () => {
    for (const slot of ["new", "old", "vacant"] as const) for (const own of [true, false]) {
      fx.cleanup();
      fx = createSelectorFixture();
      fx.slot(slot);
      const snapshot = fx.writeSnapshot("in-progress"), backups = join(fx.home, "backups");
      // Without one of its own, the update can still not know whose restore is in there.
      const text = fx.writeJournal(own ? { phase: "rolling_back", snapshot } : { phase: "activating" });
      for (const closed of [backups, snapshot]) {
        chmodSync(closed, 0);
        try {
          const result = await run({ budgetMs: 300 });
          if (own || slot === "vacant") expect([slot, own, result.code, result.outcome, readFileSync(fx.journalPath, "utf8")]).toEqual([slot, own, 75, "state-restore-unfinished", text]);
          expect([slot, own, fx.version()]).toEqual([slot, own, { new: "2.0.0", old: "1.0.0", vacant: null }[slot]]);
        } finally { chmodSync(closed, 0o700); }
      }
    }
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a proof that was seen counts although the record cannot be read any more", async () => {
    // What launcher-update-flow.mjs leaves when only the move of the package failed.
    fx.writeJournal({ phase: "rolling_back", step: "package-kept", snapshot: fx.writeSnapshot("restored") });
    let holds = 0;
    const text = readFileSync(fx.journalPath, "utf8");
    for (const lose of [() => chmodSync(fx.journalPath, 0), () => rmSync(fx.journalPath), () => writeFileSync(fx.journalPath, "{")]) {
      holds = 0;
      const write = (fd: number, record: string) => {
        if (!record.includes('"revision"')) return writeFileSync(fd, record);
        lose();
        throw Object.assign(new Error("fixture"), { code: "EIO" });
      };
      expect([lose.toString(), await run({ io: { write }, onHold: () => { holds += 1; } })]).toMatchObject([lose.toString(), { code: 75, outcome: "rollback-proof-open", error: { code: "EIO" } }]);
      expect(holds).toBeGreaterThan(0);
      rmSync(fx.journalPath, { force: true });
      writeFileSync(fx.journalPath, text, { mode: 0o600 });
    }
    expect(fx.readJournal()).toMatchObject({ phase: "rolling_back", step: "package-kept" });
    // The next start can write again and calls the rollback off.
    expect((await run()).code).toBe(0);
    expect(fx.readJournal().phase).toBe("recovery_required");
  });

  test("once a running restore was seen, only its own finished record ends the wait", async () => {
    const snapshot = fx.writeSnapshot("in-progress");
    const fence = join(snapshot, "update-snapshot-fence.json");
    const damages: [string, () => void][] = [
      ["fence is a folder", () => { rmSync(fence); mkdirSync(fence); }],
      ["fence is gone", () => rmSync(fence, { recursive: true })],
      ["fence is cut off", () => writeFileSync(fence, "{")],
      ["snapshot is gone", () => rmSync(snapshot, { recursive: true })],
      ["journal is cut off", () => writeFileSync(fx.journalPath, "{")],
      ["journal is gone", () => rmSync(fx.journalPath)],
      ...["cancelled", "closed", "recovery_required"].map((phase): [string, () => void] =>
        ["journal is " + phase, () => { fx.writeJournal({ ...fx.readJournal(), phase }); }]),
      ["another attempt began", () => { fx.writeJournal({ attempt: randomUUID(), phase: "activating" }); }],
    ];
    for (const [name, damage] of damages) {
      rmSync(snapshot, { recursive: true, force: true });
      fx.writeSnapshot("in-progress");
      fx.writeJournal({ phase: "rolling_back", owner: liveOwner(), snapshot });
      let pauses = 0;
      const pause = (ms: number) => { if (pauses++ === 0) damage(); Bun.sleepSync(ms); };
      // A look at the owner takes a PowerShell on Windows.
      expect([name, (await run({ budgetMs: process.platform === "win32" ? 3_000 : 400, io: { pause } })).code]).toEqual([name, 75]);
      expect([name, pauses]).not.toEqual([name, 1]);
    }
  }, 60_000);

  test("finished records of another restore do not end the wait", async () => {
    const snapshot = fx.writeSnapshot("in-progress");
    const other = randomUUID();
    const records: [string, object, object][] = [
      ["both", { attemptId: other }, { attemptId: other }],
      ["fence", { attemptId: other }, {}],
      ["receipt", {}, { attemptId: other }],
      ["receipt schema", {}, { schema: 2 }],
      ["no identity", { attemptId: undefined }, { attemptId: undefined }],
    ];
    for (const [name, fence, receipt] of records) {
      fx.writeSnapshot("in-progress");
      fx.writeJournal({ phase: "rolling_back", owner: liveOwner(), snapshot });
      const finish = () => {
        for (const [file, fields] of [["fence", fence], ["receipt", receipt]] as const) {
          writeFileSync(join(snapshot, "update-snapshot-" + file + ".json"), JSON.stringify({ schema: 1, attemptId: fx.attempt, state: "complete", ...fields }));
        }
        fx.writeJournal({ ...fx.readJournal(), phase: "closed" });
      };
      let pauses = 0;
      const pause = (ms: number) => { if (pauses++ === 0) finish(); Bun.sleepSync(ms); };
      expect([name, (await run({ budgetMs: 300, io: { pause } })).code]).toEqual([name, 75]);
    }
  });

  test("the wait for the restore of a live owner writes nothing", async () => {
    for (const state of ["in-progress", "failed"] as const) {
      const before = fx.writeJournal({ phase: "rolling_back", owner: liveOwner(), snapshot: fx.writeSnapshot(state) });
      const writes: string[] = [];
      const io = { write: (fd: number, text: string) => { writes.push(text); writeFileSync(fd, text); } };
      expect((await run({ budgetMs: 300, startId: "a".repeat(32), io })).code).toBe(75);
      expect(writes).toEqual([]);
      expect(readFileSync(fx.journalPath, "utf8")).toBe(before);
    }
  });

  test("a snapshot recorded while the lock is taken counts, and the hook sees the record it belongs to", async () => {
    const snapshot = join(fx.home, "backups", "update-" + fx.attempt);
    const changeWhileLocking = { write: (fd: number, text: string) => {
      writeFileSync(fd, text);
      if (text.includes('"acquiredAt"') && fx.writeSnapshot("failed")) fx.writeJournal({ phase: "rolling_back", revision: 8, snapshot });
    } };
    const seen: unknown[] = [];
    const prepareRollback: PrepareRollback = ({ journal, snapshotDir }) => { seen.push(journal.revision, snapshotDir); return { ok: true }; };
    fx.writeJournal({ phase: "rolling_back" });
    expect(await run({ io: changeWhileLocking, prepareRollback })).toMatchObject({ code: 75, outcome: "state-restore-unfinished" });
    expect(seen).toEqual([8, snapshot]);
    expect(fx.version()).toBe("2.0.0");
  });

  test("the lease of the hook is given back even when its result cannot be checked", async () => {
    const snapshot = fx.writeSnapshot("failed");
    fx.writeJournal({ phase: "rolling_back", snapshot });
    let released = 0;
    const prepareRollback: PrepareRollback = ({ snapshotDir }) => {
      renameSync(snapshotDir!, snapshotDir + "-aside");
      symlinkSync(snapshotDir + "-aside", snapshotDir!, linkType);
      return { ok: true, release: () => { released += 1; } };
    };
    expect((await run({ prepareRollback })).code).toBe(75);
    expect(released).toBe(1);
    expect(fx.version()).toBe("2.0.0");
  });

  test("a record with a snapshot elsewhere or without its policy is damaged and stays as it is", async () => {
    fx.slot("vacant");
    const snapshot = fx.writeSnapshot("not-started");
    for (const fields of [{ snapshot: "../elsewhere" }, { snapshot: fx.base }, { snapshot, snapshotPolicy: "not-required" }, { snapshotPolicy: "required" }, { rollbackPrepared: null }, { from: undefined }]) {
      const text = fx.writeJournal(fields);
      expect([fields, await run()]).toMatchObject([fields, { code: 0, outcome: "no-journal" }]);
      expect([fx.version(), readFileSync(fx.journalPath, "utf8")]).toEqual([null, text]);
    }
  });
});

describe("start records", () => {
  test("counts decide nothing unless the caller asks for it", async () => {
    fx.writeJournal({ phase: "probation", startAttempts: starts(5) });
    expect(await run({ startId, prepareRollback: hook(), io: at(200) })).toMatchObject({ code: 0, outcome: "starting-new-version" });
    expect(fx.readJournal()).toMatchObject({ startFailures: 5 });
    expect(fx.version()).toBe("2.0.0");
  });

  test("starts of an earlier boot do not count, although the uptimes fit", async () => {
    const rows = starts(3);
    const options = { startId, actOnStartFailures: true, prepareRollback: hook() };
    fx.writeJournal({ phase: "probation", startAttempts: rows });
    expect((await run({ ...options, io: at(110, "another-boot") })).outcome).toBe("starting-new-version");
    expect([fx.version(), fx.readJournal().startFailures, fx.readJournal().startAttempts.at(-1).boot]).toEqual(["2.0.0", 0, "another-boot"]);
    // Rows without a boot cannot be placed, and a boot known only by its beginning may be off by the clock.
    for (const [recorded, present, outcome] of [[undefined, BOOT, "starting-new-version"], ["since:1000", "since:1040", "starting-new-version"], ["since:1000", "since:1003", "restored"]] as const) {
      fx.writeJournal({ phase: "probation", startAttempts: rows.map(row => ({ ...row, boot: recorded })) });
      expect([recorded, present, (await run({ ...options, io: at(110, present) })).outcome]).toEqual([recorded, present, outcome]);
    }
  });

  test("the fourth start after three unsettled ones rolls back through the hook", async () => {
    fx.writeJournal({ phase: "probation" });
    for (let index = 0; index < 3; index += 1) {
      expect((await run({ startId: "start-id-" + index, actOnStartFailures: true, prepareRollback: hook(), io: at(100 + index) })).outcome).toBe("starting-new-version");
    }
    const events: string[] = [];
    expect((await run({ startId, actOnStartFailures: true, prepareRollback: hook(events), io: at(110) })).outcome).toBe("restored");
    expect(events).toEqual(["start-failures", "release"]);
    expect(fx.version()).toBe("1.0.0");
    // The previous version now gets its own three chances. Then both have failed, and nothing moves again.
    for (let index = 1; index < 3; index += 1) expect((await run({ startId: startId + index, actOnStartFailures: true, io: at(110 + index) })).code).toBe(0);
    const before = picture();
    expect(await run({ startId, actOnStartFailures: true, prepareRollback: hook(), io: at(120) })).toMatchObject({ code: 75, outcome: "both-versions-failed" });
    expect(picture()).toEqual(before);
    expect((await run({ startId, actOnStartFailures: true, io: at(121 + START_WINDOW_SECONDS) })).code).toBe(0);
    expect((await run({ startId, actOnStartFailures: true, io: at(5) })).code).toBe(0);
  });

  test("starts from before the swap are no failures of the new version", async () => {
    fx.slot("vacant");
    fx.writeJournal({ owner: liveOwner() });
    for (let index = 0; index < 3; index += 1) expect((await run({ startId: "start-id-" + index, actOnStartFailures: true, io: at(100 + index) })).outcome).toBe("owner-alive");
    expect(fx.readJournal().startAttempts.map((row: { slot: string }) => row.slot)).toEqual(["vacant", "vacant", "vacant"]);
    // The owner finishes the swap and dies before anything started.
    writeTree(fx.live, "2.0.0");
    fx.writeJournal({ ...fx.readJournal(), phase: "swapped", owner: deadOwner(), to: { ...fx.to, identity: folderIdentity(fx.live) } });
    const events: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      expect((await run({ startId: "later-id-" + index, actOnStartFailures: true, prepareRollback: hook(events), io: at(110 + index) })).outcome).toBe("starting-new-version");
      expect(fx.readJournal().startFailures).toBe(index);
    }
    expect(settleStartAttempts({ home: fx.home, root: fx.live, outcome: "clean", startId: "later-id-2", io: at(113) })).toBe(true);
    expect(fx.readJournal()).toMatchObject({ startFailures: 2, startAttempts: { length: 6, 5: { id: "later-id-2", settled: true } } });
    expect([events, fx.version()]).toEqual([[], "2.0.0"]);
  });

  test("three failures without a hook keep the new version, without a previous version they ask for safe mode", async () => {
    fx.writeJournal({ phase: "probation", startAttempts: starts(3) });
    expect(await run({ actOnStartFailures: true, io: at(200) })).toMatchObject({ code: 0, outcome: "starting-new-version" });
    rmSync(fx.previous, { recursive: true });
    expect(await run({ actOnStartFailures: true, io: at(200) })).toMatchObject({ code: 75, outcome: "no-usable-version" });
  });

  test("old rows, rows from before a reboot and starts without an id do not count", async () => {
    fx.writeJournal({ phase: "probation", startAttempts: starts(3) });
    expect((await run({ actOnStartFailures: true, io: at(110 + START_WINDOW_SECONDS) })).outcome).toBe("starting-new-version");
    expect(fx.readJournal()).toMatchObject({ startFailures: 0, startAttempts: starts(3) });
    fx.writeJournal({ phase: "probation", startAttempts: starts(3) });
    expect((await run({ actOnStartFailures: true, io: at(50) })).outcome).toBe("starting-new-version");
    fx.writeJournal({ phase: "probation" });
    for (let index = 0; index < 5; index += 1) {
      expect((await run({ startId: "short", actOnStartFailures: true, io: at(200) })).outcome).toBe("starting-new-version");
    }
    expect(fx.readJournal()).toMatchObject({ startAttempts: [], newVersionStarted: true });
  });

  test("a clean exit takes back its own start and no other", async () => {
    const settle = (outcome: "clean" | "stable", id?: string) => settleStartAttempts({ home: fx.home, root: fx.live, outcome, startId: id, io: at(150) });
    // The rows stay: the updater takes an update without any for one that never started.
    const ids = () => fx.readJournal().startAttempts.filter((row: { settled?: boolean }) => !row.settled).map((row: { id: string }) => row.id);
    fx.writeJournal({ phase: "probation" });
    await run({ startId: "launch-a-1", io: at(100) });
    await run({ startId: "launch-b-1", io: at(101) });
    expect(settle("clean", "launch-a-1")).toBe(true);
    expect(ids()).toEqual(["launch-b-1"]);
    expect(settle("clean", "launch-a-1")).toBe(false);
    await run({ startId: "launch-b-1", io: at(101) });
    expect(settle("clean", "launch-b-1")).toBe(true);
    expect(ids()).toEqual(["launch-b-1"]);
    expect(settleStartAttempts({ home: fx.home, root: join(fx.scope, "other"), outcome: "stable", io: at(150) })).toBe(false);
    expect(settle("stable")).toBe(true);
    expect(ids()).toEqual([]);
    expect(fx.readJournal()).toMatchObject({ phase: "probation", startAttempts: { length: 3 }, startFailures: 0 });
  });

  test("the id cmd.exe builds from its clock is normalized the same way for both sides", async () => {
    fx.writeJournal({ phase: "probation" });
    await run({ startId: "123-456-789-12- 9:05:01,23" });
    expect(fx.readJournal().startAttempts[0].id).toBe("123-456-789-12-9-05-01-23");
    expect(settleStartAttempts({ home: fx.home, root: fx.live, outcome: "clean", startId: "123-456-789-12- 9:05:01,23" })).toBe(true);
  });
});

describe("the activation lock", () => {
  const lockPath = () => join(fx.update, "journal.lock");
  const lockRecord = (pid: number, startIdOfHolder: string | null) => ({
    schema: 1, kind: "update", home: fx.home, pid, startId: startIdOfHolder, ownerScope: ownerScope(), token: randomUUID(), acquiredAt: Date.now(), expiresAt: Date.now() + 1000,
  });
  beforeEach(() => { fx.slot("vacant"); fx.writeJournal(); });

  test("a lock of a live process, a damaged one and one of another home are respected", async () => {
    const mine = lockRecord(process.pid, selfStartIdentity() ?? null);
    for (const text of [JSON.stringify(mine), "{", JSON.stringify({ ...lockRecord(deadPid(), selfStartIdentity() ?? null), home: "/another" })]) {
      writeFileSync(lockPath(), text);
      expect(await run()).toMatchObject({ code: 0, outcome: "lock-busy" });
      expect(readFileSync(lockPath(), "utf8")).toBe(text);
      expect(fx.version()).toBeNull();
    }
  });

  test("a lock or claim in a format Phase 1 does not know is left alone, although its PID is unused", async () => {
    const valid = lockRecord(deadPid(), selfStartIdentity() ?? null);
    const changes = [
      { startId: "invalid-identity" }, { startId: 5 }, { startId: "linux:" + "9".repeat(130) }, { token: "no-uuid" }, { acquiredAt: "now" },
      { ownerScope: { ...ownerScope(), region: "x" } }, { ownerScope: { ...ownerScope(), host: "" } }, { ownerScope: { unprovable: true, host: "x" } },
    ];
    const journal = readFileSync(fx.journalPath, "utf8");
    const claim = join(fx.update, "journal.lock.takeover." + randomUUID());
    for (const change of changes) {
      const text = JSON.stringify({ ...valid, ...change });
      writeFileSync(lockPath(), text);
      expect([change, (await run({ budgetMs: 100 })).outcome]).toEqual([change, "lock-busy"]);
      expect(readFileSync(lockPath(), "utf8")).toBe(text);
      rmSync(lockPath());
      mkdirSync(claim);
      writeFileSync(join(claim, "claim.json"), text);
      expect([change, (await run({ budgetMs: 100 })).outcome]).toEqual([change, "claim-unknown"]);
      expect(readFileSync(join(claim, "claim.json"), "utf8")).toBe(text);
      rmSync(claim, { recursive: true });
    }
    // A claim is named after a token, and its folder holds nothing else.
    for (const [name, more] of [["not-a-uuid", false], [randomUUID(), true], [randomUUID() + ".tmp." + valid.token + ".tmp." + valid.token, false]] as const) {
      const wrong = join(fx.update, "journal.lock.takeover." + name);
      mkdirSync(wrong);
      writeFileSync(join(wrong, "claim.json"), JSON.stringify(valid));
      if (more) writeFileSync(join(wrong, "notes"), "");
      expect([name, (await run({ budgetMs: 100 })).outcome, readdirSync(wrong).length]).toEqual([name, "claim-unknown", more ? 2 : 1]);
      rmSync(wrong, { recursive: true });
    }
    // An unpublished claim carries its own token in its name.
    const unpublished = claim + ".tmp." + randomUUID();
    mkdirSync(unpublished);
    writeFileSync(join(unpublished, "claim.json"), JSON.stringify(valid));
    expect((await run({ budgetMs: 100 })).outcome).toBe("claim-unknown");
    expect(readdirSync(unpublished)).toEqual(["claim.json"]);
    expect(readFileSync(fx.journalPath, "utf8")).toBe(journal);
    renameSync(unpublished, claim + ".tmp." + valid.token);
    expect((await run()).outcome).toBe("restored");
    expect(readdirSync(fx.update)).toEqual(["journal.json"]);
  });

  test("an unpublished claim that a kill left unreadable is kept and ignored, a readable one that is wrong is respected", async () => {
    const token = randomUUID();
    const unpublished = join(fx.update, "journal.lock.takeover." + randomUUID() + ".tmp." + token);
    const file = join(unpublished, "claim.json");
    const valid = JSON.stringify({ pid: deadPid(), startId: selfStartIdentity() ?? null, ownerScope: ownerScope(), token, acquiredAt: 1 });
    const unreadable: [string, () => void][] = [
      ["no file", () => {}], ["an empty file", () => writeFileSync(file, "")], ["half a file", () => writeFileSync(file, valid.slice(0, 40))], ["a folder", () => mkdirSync(file)],
      ["another file only", () => writeFileSync(join(unpublished, "notes"), "")],
    ];
    const begin = () => { rmSync(unpublished, { recursive: true, force: true }); mkdirSync(unpublished); };
    // With and without a dead lock that has to be taken over meanwhile, and whatever the age of the folder is.
    for (const locked of [false, true]) for (const age of [0, 3_600]) for (const [name, leave] of unreadable) {
      fx.writeJournal({ phase: "swapped" });
      if (!existsSync(fx.live)) writeTree(fx.live, "2.0.0");
      if (locked) writeFileSync(lockPath(), JSON.stringify(lockRecord(deadPid(), selfStartIdentity() ?? null)));
      begin();
      leave();
      const time = Date.now() / 1000 - age;
      utimesSync(unpublished, time, time);
      const left = readdirSync(unpublished);
      expect([name, locked, age, (await run()).outcome]).toEqual([name, locked, age, "cancelled"]);
      expect(readdirSync(unpublished)).toEqual(left);
      expect(readdirSync(fx.update).sort()).toEqual([basename(unpublished), "journal.json"].sort());
    }
    for (const text of ["{}", "null", "[]", '"text"', valid.replace(token, randomUUID()), valid.replace(/"pid":\d+/, '"pid":"x"')]) {
      const journal = fx.writeJournal({ phase: "swapped" });
      begin();
      writeFileSync(file, text);
      expect([text, await run({ budgetMs: 100 })]).toMatchObject([text, { code: 0, outcome: "lock-busy" }]);
      expect([readFileSync(file, "utf8"), readFileSync(fx.journalPath, "utf8")]).toEqual([text, journal]);
    }
    // One of a living process is about to be published.
    begin();
    writeFileSync(file, JSON.stringify({ ...JSON.parse(valid), ...liveOwner(), epoch: undefined }));
    expect((await run({ budgetMs: 100 })).outcome).toBe("lock-busy");
  });

  test("a claim that is wrong keeps a working version from nothing, and an empty slot from pretending to start", async () => {
    const claim = claimPath(randomUUID());
    const wrong = JSON.stringify({ pid: deadPid(), startId: "invalid", ownerScope: ownerScope(), token: randomUUID(), acquiredAt: 1 });
    for (const [phase, fields, slot, code, outcome] of [
      ["swapped", {}, "new", 0, "lock-busy"], ["rolling_back", {}, "new", 0, "lock-busy"], ["rolling_back", { rollbackPrepared: 1 }, "new", 75, "rollback-proof-open"],
      ["activating", {}, "vacant", 75, "claim-unknown"], ["rolling_back", {}, "vacant", 75, "claim-unknown"],
    ] as const) {
      fx.cleanup();
      fx = createSelectorFixture();
      fx.slot(slot);
      const journal = fx.writeJournal({ phase, ...fields });
      const path = join(fx.update, basename(claim));
      mkdirSync(path);
      writeFileSync(join(path, "claim.json"), wrong);
      const result = await run({ budgetMs: 100 });
      expect([phase, slot, result]).toMatchObject([phase, slot, { code, outcome }]);
      if (outcome === "claim-unknown") expect(result.message).toContain(path);
      expect([readFileSync(join(path, "claim.json"), "utf8"), readFileSync(fx.journalPath, "utf8")]).toEqual([wrong, journal]);
      expect(fx.version(fx.previous)).toBe("1.0.0");
    }
    // A living claimant may be filling the slot right now, so the service just tries again.
    fx.cleanup();
    fx = createSelectorFixture();
    fx.slot("vacant");
    fx.writeJournal();
    writeClaim(randomUUID(), liveOwner());
    expect(await run({ budgetMs: 100 })).toMatchObject({ code: 0, outcome: "lock-busy" });
  });

  test("a dead claim without a start identity is cleared only where Node cannot read one", async () => {
    writeClaim(randomUUID(), { pid: deadPid(), startId: null });
    const before = readdirSync(fx.update).sort();
    for (const platform of ["linux", "freebsd"]) {
      expect((await run({ budgetMs: 100, host: { platform } })).outcome).toBe("claim-unknown");
      expect(readdirSync(fx.update).sort()).toEqual(before);
    }
    for (const platform of ["darwin", "win32"]) {
      fx.cleanup();
      fx = createSelectorFixture();
      fx.slot("vacant");
      fx.writeJournal();
      writeClaim(randomUUID(), { pid: deadPid(), startId: null });
      expect((await run({ host: { platform, underBun: true } })).outcome).toBe("restored");
      expect(readdirSync(fx.update)).toEqual(["journal.json"]);
    }
  });

  test("the lock of a dead process is taken over and nothing is left behind", async () => {
    writeFileSync(lockPath(), JSON.stringify(lockRecord(deadPid(), selfStartIdentity() ?? null)));
    expect((await run()).outcome).toBe("restored");
    expect(readdirSync(fx.update)).toEqual(["journal.json"]);
  });

  test.skipIf(process.platform !== "linux")("without one it publishes no lock on Linux either, where nobody could clear it", async () => {
    let locks = 0;
    const write = (fd: number, text: string) => { if (text.includes('"acquiredAt"')) locks += 1; writeFileSync(fd, text); };
    expect(await run({ io: { startIdentity: () => undefined, write } })).toMatchObject({ code: 0, error: { code: "ESELECTORIDENTITY" } });
    expect([locks, readdirSync(fx.update)]).toEqual([0, ["journal.json"]]);
    expect((await run()).outcome).toBe("restored");
  });

  test("a slow takeover of a dead lock ends with the lock, not with another start", async () => {
    fx.writeDeadLock();
    // Longer than a start waits for a lock that somebody holds.
    const startIdentity = (pid: number) => { Bun.sleepSync(1_100); return pid === process.pid ? selfStartIdentity() : undefined; };
    expect((await run({ io: { startIdentity } })).outcome).toBe("restored");
    expect(readdirSync(fx.update)).toEqual(["journal.json"]);
  }, 30_000);

  test("without an exact identity of its own the selector publishes no claim", async () => {
    writeFileSync(lockPath(), JSON.stringify(lockRecord(deadPid(), selfStartIdentity() ?? null)));
    const result = await run({ io: { startIdentity: () => undefined } });
    expect(result).toMatchObject({ code: 0, outcome: "failed", error: { code: "ESELECTORIDENTITY" } });
    expect(readdirSync(fx.update).sort()).toEqual(["journal.json", "journal.lock"]);
  });

  test("Node on macOS leaves the takeover to a Bun, which can say exactly who owns it", async () => {
    const io = { startIdentity: () => undefined };
    for (const slot of ["vacant", "new"] as const) {
      fx.cleanup();
      fx = createSelectorFixture();
      fx.slot(slot);
      const before = fx.writeJournal({ phase: slot === "new" ? "rolling_back" : "activating" });
      const folders = readdirSync(fx.scope).sort();
      const result = await run({ host: { platform: "darwin", underBun: false }, prepareRollback: () => ({ ok: true }), io });
      expect(result).toMatchObject({ code: 0, error: { code: "ESELECTORIDENTITY" }, installation: fx.live });
      expect(bunRetryBudget(result, 9_000, { platform: "darwin", underBun: false })).toBe(9_000);
      expect(readFileSync(fx.journalPath, "utf8")).toBe(before);
      expect(readdirSync(fx.scope).sort()).toEqual(folders);
      // Nothing better is left to try there, and an empty slot helps nobody.
      expect((await run({ host: { platform: "darwin", underBun: true }, prepareRollback: () => ({ ok: true }), io })).outcome).toBe("restored");
    }
  });

  test("claims of live processes block, those of dead ones and old empty ones are removed", async () => {
    const claim = join(fx.update, "journal.lock.takeover." + randomUUID());
    const write = (pid: number, start: string | null) => {
      mkdirSync(claim, { recursive: true });
      writeFileSync(join(claim, "claim.json"), JSON.stringify({ pid, startId: start, ownerScope: ownerScope(), token: randomUUID(), acquiredAt: 1 }));
    };
    write(process.pid, selfStartIdentity() ?? null);
    expect((await run()).outcome).toBe("lock-busy");
    rmSync(claim, { recursive: true });
    mkdirSync(claim);
    expect((await run()).outcome).toBe("lock-busy");
    utimesSync(claim, 1, 1);
    expect((await run()).outcome).toBe("restored");
    write(deadPid(), selfStartIdentity() ?? null);
    fx.writeJournal({ phase: "swapped" });
    expect((await run()).outcome).toBe("cancelled");
    expect(readdirSync(fx.update)).toEqual(["journal.json"]);
  });

  const claimPath = (key: string) => join(fx.update, "journal.lock.takeover." + key);
  /** A claim for the lock or claim with this token. Returns its own token. */
  const writeClaim = (key: string, holder: { pid: number; startId: string | null } = { pid: deadPid(), startId: selfStartIdentity() ?? null }) => {
    const token = randomUUID();
    mkdirSync(claimPath(key));
    writeFileSync(join(claimPath(key), "claim.json"), JSON.stringify({ pid: holder.pid, startId: holder.startId, ownerScope: ownerScope(), token, acquiredAt: 1 }));
    return token;
  };

  test("a dead lock whose takeovers died as well is still taken over, and nothing is left behind", async () => {
    for (const depth of [1, 2, 3]) {
      fx.cleanup();
      fx = createSelectorFixture();
      fx.slot("vacant");
      fx.writeJournal();
      const lock = lockRecord(deadPid(), selfStartIdentity() ?? null);
      writeFileSync(lockPath(), JSON.stringify(lock));
      let key = lock.token;
      for (let index = 0; index < depth; index += 1) key = writeClaim(key);
      expect([depth, (await run()).outcome]).toEqual([depth, "restored"]);
      expect(readdirSync(fx.update)).toEqual(["journal.json"]);
    }
  });

  // Before it claims the lock, the selector looks up its own start, which takes a PowerShell on Windows. The wait for the
  // lock still ends after one second.
  const claimBudget = process.platform === "win32" ? 17_000 : 900;

  test("a claim that takes the place of a dead one is never removed", async () => {
    const replacements: [string, (path: string, key: string) => void][] = [
      ["another process cleared the dead claim and published its own", (path, key) => { rmSync(path, { recursive: true }); writeClaim(key, liveOwner()); }],
      ["another process has a claim elsewhere", () => { writeClaim(randomUUID(), liveOwner()); }],
    ];
    for (const [name, replace] of replacements) for (const moment of ["while the dead claim is judged", "after the own claim is published"]) {
      fx.cleanup();
      fx = createSelectorFixture();
      fx.slot("vacant");
      const journal = fx.writeJournal();
      const lock = lockRecord(deadPid(), selfStartIdentity() ?? null);
      const lockText = JSON.stringify(lock);
      writeFileSync(lockPath(), lockText);
      writeClaim(lock.token);
      const claimant = JSON.parse(readFileSync(join(claimPath(lock.token), "claim.json"), "utf8")).pid;
      let after: string[] | undefined;
      const change = () => { if (!after) { replace(claimPath(lock.token), lock.token); after = readdirSync(fx.update).sort(); } };
      const result = await run({ budgetMs: claimBudget, io: {
        kill: (pid, signal) => { if (pid === claimant && moment.startsWith("while")) change(); process.kill(pid, signal); },
        pause: ms => { if (ms > 100) change(); Bun.sleepSync(ms); },
      } });
      expect([name, moment, result.outcome]).toEqual([name, moment, "lock-busy"]);
      const live = readdirSync(fx.update).filter(entry => entry.startsWith("journal.lock.takeover."))
        .filter(entry => JSON.parse(readFileSync(join(fx.update, entry, "claim.json"), "utf8")).pid === liveOwner().pid);
      expect([name, moment, live.length]).toEqual([name, moment, 1]);
      expect(readFileSync(lockPath(), "utf8")).toBe(lockText);
      expect(readFileSync(fx.journalPath, "utf8")).toBe(journal);
    }
  }, 60_000);

  test("a lock that was replaced after the own claim was published is not removed", async () => {
    const dead = lockRecord(deadPid(), selfStartIdentity() ?? null);
    const replacement = JSON.stringify(lockRecord(process.pid, selfStartIdentity() ?? null));
    writeFileSync(lockPath(), JSON.stringify(dead));
    writeClaim(dead.token);
    const pause = (ms: number) => { if (ms > 100) { rmSync(lockPath()); writeFileSync(lockPath(), replacement); } };
    expect((await run({ budgetMs: claimBudget, io: { pause } })).outcome).toBe("lock-busy");
    expect(readFileSync(lockPath(), "utf8")).toBe(replacement);
  }, 60_000);

  test("a journal that changes while the lock is taken is judged again", async () => {
    const io = { write: (fd: number, text: string) => { writeFileSync(fd, text); if (text.includes('"acquiredAt"')) fx.writeJournal({ phase: "closed" }); } };
    expect((await run({ io })).outcome).toBe("nothing-to-do");
    expect(fx.version()).toBeNull();
  });

  test("the lock is published by a hard link, as other owners expect", async () => {
    let inside: string[] = [];
    fx.writeJournal({ phase: "rolling_back" });
    await run({ prepareRollback: () => { inside = readdirSync(fx.update); linkSync(lockPath(), join(fx.base, "seen-lock")); return { ok: false }; } });
    expect(inside.sort()).toEqual(["journal.json", "journal.lock"]);
    expect(JSON.parse(readFileSync(join(fx.base, "seen-lock"), "utf8"))).toMatchObject({ schema: 1, kind: "update", home: fx.home, pid: process.pid });
    expect(existsSync(lockPath())).toBe(false);
  });
});

describe("parity with the modules a copied file cannot import", () => {
  test("the owner scope", () => {
    const shared = ownerScope();
    expect(selectorOwnerScope()).toEqual("pidNamespace" in shared || process.platform !== "linux" ? { ...shared } : { unprovable: true });
  });

  test("the installation checks", () => {
    const damage: [string, (root: string) => void][] = [
      ["nothing", () => {}],
      ["manifest", root => rmSync(join(root, "package.json"))],
      ["version", root => writeFileSync(join(root, "package.json"), JSON.stringify({ version: "9.9.9", dependencies: { bun: "1", zod: "1" } }))],
      ["launcher", root => truncateSync(join(root, "bin", "ocx.mjs"), 1023)],
      ["Bun", root => truncateSync(join(root, "node_modules", "bun", "bin", "bun.exe"), 10 * 1024 * 1024 - 1)],
      ["Bun package", root => rmSync(join(root, "node_modules", "bun"), { recursive: true })],
      ["zod", root => rmSync(join(root, "node_modules", "zod"), { recursive: true })],
    ];
    for (const [name, change] of damage) {
      const root = join(fx.base, "tree-" + name.replaceAll(" ", "-"));
      writeTree(root, "1.0.0");
      change(root);
      expect([name, installTreeFailures(root, "1.0.0").length === 0]).toEqual([name, verifyInstallTree(root, "1.0.0").ok]);
    }
  });
});

describe("the start surface", () => {
  test("runtimes are tried in order: installed Bun, preserved Bun, recorded Node", () => {
    const bun = join("node_modules", "bun", "bin", "bun.exe");
    const list = (options: object) => selectorRuntimeCandidates({ root: fx.live, ...options }).map(({ kind, path }) => [kind, path]);
    expect(list({ previousNames: ["opencodex", ".ocx-failed-x", ".ocx-backup-1", ".ocx-lkg-2", ".ocx-lkg-1"], nodePath: "/usr/bin/node" })).toEqual([
      ["bun", join(fx.live, bun)],
      ...[".ocx-lkg-1", ".ocx-lkg-2", ".ocx-backup-1"].flatMap(name => [
        ["previous-bun", join(fx.scope, name, basename(fx.live), bun)], ["previous-bun", join(fx.scope, name, bun)],
      ]),
      ["node", "/usr/bin/node"],
    ]);
    expect(list({ installedBun: "/opt/bun" })).toEqual([["bun", "/opt/bun"]]);
  });

  test("the environment can only shorten the limit", () => {
    expect([undefined, "", "abc", "-5", "0", "99999999", "250"].map(selectorTimeout)).toEqual([20_000, 20_000, 20_000, 20_000, 20_000, 20_000, 250]);
  });

  test("a second try under Bun happens on macOS only, never after safe mode was decided and only in the time left", () => {
    const failed = { code: 0, outcome: "failed", error: { code: "ESELECTORIDENTITY" }, installation: fx.live } as const;
    const mac = { platform: "darwin", underBun: false };
    expect(bunRetryBudget(failed, 9_000.7, mac)).toBe(9_000);
    expect(bunRetryBudget(failed, 999, mac)).toBe(0);
    expect(bunRetryBudget({ ...failed, code: 75 }, 9_000, mac)).toBe(0);
    expect(bunRetryBudget({ ...failed, error: { code: "ENOSPC" } }, 9_000, mac)).toBe(0);
    expect(bunRetryBudget(failed, 9_000, { ...mac, underBun: true })).toBe(0);
    expect(bunRetryBudget(failed, 9_000, { ...mac, platform: "linux" })).toBe(0);
  });

  test("arguments", () => {
    const entry = join(fx.update, "selector.mjs");
    expect(parseSelectorArguments(["repair"], entry)).toMatchObject({ mode: "repair", home: fx.home, root: undefined });
    expect(parseSelectorArguments(["start", "--root", fx.live, "--home", fx.base, "--launcher", join(fx.base, "ocx"), "--port", "4321", "--act-on-start-failures"], entry))
      .toMatchObject({ mode: "start", home: fx.base, root: fx.live, launcher: join(fx.base, "ocx"), port: 4321, actOnStartFailures: true });
    expect(parseSelectorArguments(["start"], entry)).toMatchObject({ launcher: undefined, port: undefined, actOnStartFailures: false });
    expect(parseSelectorArguments(["start", "--launcher"], entry)).toBeNull();
    for (const argv of [[], ["stop"], ["start", "--root"], ["start", "--root", "relative"], ["start", "repair"], ["start", "--port"], ["start", "--port", "0"], ["start", "--port", "65536"]]) expect(parseSelectorArguments(argv, entry)).toBeNull();
  });

  test("the shell line keeps the existing launch line byte for byte at its end", () => {
    const existing = "CODEX_HOME='/x y' exec '/it'\\''s/bun' 'cli' start --port 1 >> '/log' 2>&1";
    const line = posixSelectorInvocation({ home: "/home/it's", root: "/p/@bitkyc08/opencodex", nodePath: "/n/node", existing });
    expect(line.endsWith("; " + existing)).toBe(true);
    expect(line).not.toContain("\n");
    expect(() => posixSelectorInvocation({ home: "/a\0b", root: "/p/x", existing })).toThrow("unusable path");
  });

  test("the batch lines double percent signs, keep the wrapper labels and try the runtimes in order", () => {
    const { before, routines } = windowsSelectorLines({ home: "C:\\Users\\100% me\\.opencodex", root: "C:\\npm\\@bitkyc08\\opencodex", nodePath: "C:\\node\\node.exe", loopLabel: "again", stoppedLabel: "done" });
    expect(before).toEqual([
      'set "OCX_START_ID=%RANDOM%-%RANDOM%-%RANDOM%-%RANDOM%-%TIME%"', "call :ocx_selector",
      'if "%ERRORLEVEL%"=="74" goto done', 'if "%ERRORLEVEL%"=="75" goto ocx_selector_hold',
    ]);
    expect(routines).toContain('set "OCX_SEL_HOME=C:\\Users\\100%% me\\.opencodex"');
    expect(routines).toContain("goto again");
    expect(routines.filter(line => line.includes("OCX_SEL_RT=")).map(line => line.trim())).toEqual([
      'set "OCX_SEL_RT=C:\\npm\\@bitkyc08\\opencodex\\node_modules\\bun\\bin\\bun.exe"',
      ...Array(2).fill(['set "OCX_SEL_RT=%%~fL\\opencodex\\node_modules\\bun\\bin\\bun.exe"', 'set "OCX_SEL_RT=%%~fL\\node_modules\\bun\\bin\\bun.exe"']).flat(),
      'set "OCX_SEL_RT=C:\\node\\node.exe"',
    ]);
    // A Bun has to be a whole binary, as selectSelectorRuntime asks. A recorded Node may be a small launcher.
    expect(routines.filter(line => line.includes("OCX_SEL_MIN=")).map(line => line.trim())).toEqual([...Array(5).fill('set "OCX_SEL_MIN=1000000"'), 'set "OCX_SEL_MIN=1"']);
    expect(routines).toContain("if %OCX_SEL_BYTES% LSS %OCX_SEL_MIN% exit /b 0");
    expect(routines.filter(line => line.startsWith("for /d"))).toEqual([".ocx-lkg-", ".ocx-backup-"].map(prefix => 'for /d %%L in ("C:\\npm\\@bitkyc08\\' + prefix + '*") do ('));
    for (const home of ['C:\\a"b', "C:\\a\nb"]) expect(() => windowsSelectorLines({ home, root: "C:\\npm\\x" })).toThrow("unusable path");
  });
});
