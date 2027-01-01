// The selector as a service starts it: a copy outside the repository, under Node and under Bun.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createServer, isIP, type AddressInfo, type Server } from "node:net";
import { hostname, networkInterfaces } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { ownerScope } from "../../src/lib/process-holder.mjs";
import { posixSelectorInvocation, windowsSelectorLines } from "../../src/update/selector.mjs";
import { repoPath } from "../helpers/repo-root";
import { createSelectorFixture, deadPid, folderIdentity, liveOwner, realNode, writeTree, type SelectorFixture } from "../helpers/update-selector-fixture";

const node = realNode();
if (!node && process.env.CI) throw new Error("the selector has to be tested under Node as well");
const runtimes: [string, string][] = [["bun", process.execPath], ...(node ? [["node", node] as [string, string]] : [])];
const posix = process.platform !== "win32";
const SLOW = 60_000;

let fx: SelectorFixture;
let selector: string;
/** BUN_OPTIONS takes a backslash as an escape, which a space needs. */
const bunPreload = (path: string) => ({ BUN_OPTIONS: "--preload " + path.replaceAll("\\", "/").replaceAll(" ", "\\ ") });
function fresh(withBun = false) {
  fx = createSelectorFixture();
  selector = fx.installSelector();
  if (withBun) for (const folder of [fx.live, fx.previous]) copyFileSync(process.execPath, join(folder, "node_modules", "bun", "bin", "bun.exe"), constants.COPYFILE_FICLONE);
}
beforeEach(() => fresh());
afterEach(() => fx.cleanup());

const env = (extra: Record<string, string | undefined> = {}) => ({ ...process.env, ...extra });
function start(runtime: string, extra: Record<string, string | undefined> = {}, args: string[] = []) {
  const result = spawnSync(runtime, [selector, "start", "--home", fx.home, "--root", fx.live, ...args], { cwd: fx.base, encoding: "utf8", env: env(extra), timeout: 40_000 });
  return { code: result.status, output: result.stdout + result.stderr };
}
/** For tests that serve something themselves meanwhile. */
async function startAsync(runtime: string) {
  const child = spawn(runtime, [selector, "start", "--home", fx.home, "--root", fx.live], { cwd: fx.base, env: env(), stdio: ["ignore", "ignore", "pipe"] });
  let output = "";
  child.stderr.setEncoding("utf8").on("data", text => { output += text; });
  const code = await new Promise<number | null>(done => child.once("close", done));
  return { code, output };
}
const journalText = () => readFileSync(fx.journalPath, "utf8");
const leftovers = () => readdirSync(fx.update).filter(name => name !== "selector.mjs" && name !== "journal.json");

test("the file imports nothing but builtins, so a copy can run anywhere", () => {
  const imports = [...readFileSync(selector, "utf8").matchAll(/^(?:import|export)\b[^;]*?\bfrom "([^"]+)";/gm)].map(match => match[1]!);
  expect(imports.length).toBeGreaterThan(5);
  expect(imports.filter(name => !name.startsWith("node:"))).toEqual([]);
  expect([...readFileSync(selector, "utf8").matchAll(/(?:\bimport|\brequire|import\.meta\.url\))\(\s*"([^"]+)"/g)].map(match => match[1])).toEqual(["bun:ffi"]);
});

test("a program that has the selector bundled into it runs to its own end", async () => {
  const entry = join(fx.base, "app.ts");
  writeFileSync(entry, "import { runSelector } from " + JSON.stringify(repoPath("src/update/selector.mjs")) + ';\nsetTimeout(() => console.log("app finished", typeof runSelector), 300);\n');
  for (const [name, runtime] of runtimes) {
    const built = await Bun.build({ entrypoints: [entry], target: name === "node" ? "node" : "bun" });
    const bundle = join(fx.base, name + "-app.mjs");
    writeFileSync(bundle, await built.outputs[0]!.text());
    for (const args of [[], ["start"], ["repair"]]) {
      const { status, stdout, stderr } = spawnSync(runtime, [bundle, ...args], { cwd: fx.base, encoding: "utf8", env: env() });
      expect([name, args, status, stdout.trim(), stderr]).toEqual([name, args, 0, "app finished function", ""]);
    }
  }
}, SLOW);

for (const [name, runtime] of runtimes) describe("a copy under " + name, () => {
  // Node cannot read its own exact start identity on macOS, so it leaves every change to a Bun of the installation.
  const handsOver = process.platform === "darwin" && name === "node";
  beforeEach(() => { if (handsOver) { fx.cleanup(); fresh(true); } });

  test("restores the previous version after a power loss between the renames", () => {
    fx.slot("vacant");
    fx.writeJournal();
    expect(start(runtime)).toMatchObject({ code: 0, output: expect.stringContaining("1.0.0 is back in place") });
    expect(fx.version()).toBe("1.0.0");
    expect(fx.readJournal().phase).toBe("cancelled");
    expect(leftovers()).toEqual([]);
    // The next start finds nothing to do and says nothing.
    const before = journalText();
    expect(start(runtime)).toEqual({ code: 0, output: "" });
    expect(journalText()).toBe(before);
  }, SLOW);

  // Linux has only one spelling of a folder.
  test.skipIf(process.platform === "linux")("another spelling of the same folders is the same home and the same installation", () => {
    /** The short name on Windows (RUNNER~1), other letters on macOS. */
    const other = (path: string) => {
      const base = posix ? join(dirname(fx.base), basename(fx.base).toUpperCase())
        : spawnSync("cmd.exe", ["/d", "/s", "/c", '"for %I in ("' + fx.base + '") do @echo %~sI"'], { encoding: "utf8", windowsVerbatimArguments: true }).stdout.trim();
      return base + path.slice(fx.base.length);
    };
    if (other(fx.base) === fx.base) return console.warn("NOT TESTED: this volume has no second spelling of " + fx.base);
    expect(folderIdentity(other(fx.live))).toBe(folderIdentity(fx.live));
    const run = (home: string, root: string) => spawnSync(runtime, [selector, "start", "--home", home, "--root", root], { cwd: fx.base, encoding: "utf8", env: env({ OCX_SELECTOR_TIMEOUT_MS: "8000" }), timeout: 40_000 });
    const begin = () => { fx.cleanup(); fresh(handsOver); fx.slot("vacant"); };
    // The service has one spelling and the updater wrote the other one, both ways round.
    const respelled = () => ({ to: { ...fx.to, root: other(fx.live) }, from: { ...fx.from, root: other(fx.previous) } });
    for (const [recorded, home, root] of [[false, true, true], [false, false, true], [true, false, false], [true, true, false]]) {
      begin();
      fx.writeJournal(recorded ? respelled() : {});
      const { status, stderr } = run(home ? other(fx.home) : fx.home, root ? other(fx.live) : fx.live);
      expect([recorded, home, root, status, fx.version(), stderr]).toEqual([recorded, home, root, 0, "1.0.0", expect.stringContaining("is back in place")]);
    }
    // An unfinished state restore keeps blocking.
    begin();
    fx.writeJournal({ phase: "rolling_back", step: "restore-state", snapshot: fx.writeSnapshot("in-progress") });
    expect([run(other(fx.home), other(fx.live)).status, fx.version()]).toEqual([75, null]);
  }, SLOW);

  test("steps aside while the owner lives and takes over once it is dead", async () => {
    fx.slot("vacant");
    const owner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      fx.writeJournal({ owner: { pid: owner.pid, startId: null, epoch: 1 } });
      expect(start(runtime, { OCX_START_ID: "b".repeat(32) }).code).toBe(0);
      expect(fx.version()).toBeNull();
      expect(fx.readJournal()).toMatchObject({ phase: "activating", startAttempts: [{ id: "b".repeat(32) }] });
    } finally {
      const ended = new Promise(done => owner.once("exit", done));
      owner.kill("SIGKILL");
      await ended;
    }
    expect(start(runtime).code).toBe(0);
    expect(fx.version()).toBe("1.0.0");
  }, SLOW);

  test.skipIf(process.platform !== "linux")("is not fooled by a PID that another process has now", () => {
    fx.slot("vacant");
    const reused = liveOwner();
    fx.writeJournal({ owner: { ...reused, startId: reused.startId!.replace(/\d+$/, "7") } });
    expect(start(runtime).code).toBe(0);
    expect(fx.version()).toBe("1.0.0");
  }, SLOW);

  test("never touches an unknown record, whatever the installation looks like", () => {
    fx.slot("vacant");
    for (const change of [{ kind: "engine" }, { schema: 2 }, { phase: "later" }]) {
      const before = fx.writeJournal(change);
      expect(start(runtime)).toEqual({ code: 0, output: "" });
      expect(journalText()).toBe(before);
      expect(fx.version()).toBeNull();
    }
  }, SLOW);

  test("leaves an emptied Bun alone when the journal is closed or absent", () => {
    truncateSync(join(fx.live, "node_modules", "bun", "bin", "bun.exe"), 0);
    const before = fx.writeJournal({ phase: "closed", step: "restored" });
    expect(start(runtime)).toEqual({ code: 0, output: "" });
    expect(journalText()).toBe(before);
    rmSync(fx.journalPath);
    expect(start(runtime).code).toBe(0);
    expect([fx.version(), fx.version(fx.previous)]).toEqual(["2.0.0", "1.0.0"]);
  }, SLOW);

  test("refuses a linked update folder and a linked slot", () => {
    fx.slot("vacant");
    fx.writeJournal();
    const real = join(fx.base, "real-update");
    renameSync(fx.update, real);
    symlinkSync(real, fx.update, posix ? "dir" : "junction");
    const before = readFileSync(join(real, "journal.json"), "utf8");
    expect(start(runtime).code).toBe(0);
    expect(readFileSync(join(real, "journal.json"), "utf8")).toBe(before);
    expect(fx.version(fx.previous)).toBe("1.0.0");
  }, SLOW);

  test("hands over to safe mode when no usable version is left", () => {
    fx.slot("vacant");
    rmSync(fx.previous, { recursive: true });
    fx.writeJournal();
    expect(start(runtime)).toMatchObject({ code: 75, output: expect.stringContaining("No usable version is left") });
    expect(start(runtime).code).toBe(75);
  }, SLOW);

  test("fills the slot of a prepared rollback only once the proxy port is closed", async () => {
    fx.slot("vacant");
    fx.writeJournal({ phase: "rolling_back", step: "parked", rollbackPrepared: 1 });
    const listener = spawn(process.execPath, ["-e", 'require("node:net").createServer().listen(0, "127.0.0.1", function () { console.log(this.address().port); })'], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      const port = Number(await new Promise(done => listener.stdout.once("data", done)));
      writeFileSync(join(fx.home, "config.json"), JSON.stringify({ port }));
      const before = journalText();
      expect(start(runtime)).toMatchObject({ code: 75, output: expect.stringContaining("port " + port + " is in use") });
      expect([fx.version(), journalText()]).toEqual([null, before]);
    } finally {
      const ended = new Promise(done => listener.once("exit", done));
      listener.kill("SIGKILL");
      await ended;
    }
    expect(start(runtime).code).toBe(0);
    expect([fx.version(), fx.readJournal().phase]).toEqual(["1.0.0", "closed"]);
  }, SLOW);

  // In a process of its own, because the network guard of the test process answers for every address but loopback.
  test("a wildcard means every address of this machine, listed on an interface or not", async () => {
    const outside = Object.entries(networkInterfaces()).flatMap(([interfaceName, entries]) => (entries ?? []).filter(entry => !entry.internal)
      .map(entry => entry.family === "IPv6" && entry.scopeid ? entry.address + "%" + (posix ? interfaceName : entry.scopeid) : entry.address));
    // Linux and Windows serve all of 127.0.0.0/8, and no interface lists it.
    if (process.platform !== "darwin") outside.push("127.0.0.2");
    // A Mac can have a dozen tunnel addresses. The last ones of each family stand for them.
    else outside.splice(0, outside.length, ...[4, 6].flatMap(family => outside.filter(address => isIP(address.split("%")[0]!) === family).slice(-2)));
    const begin = (file: string, record: object) => {
      fx.cleanup();
      fresh(handsOver);
      fx.slot("vacant");
      fx.writeJournal({ phase: "rolling_back", step: "parked", rollbackPrepared: 1 });
      writeFileSync(join(fx.home, file), JSON.stringify(file === "config.json" ? record : { pid: deadPid(), ...record }));
    };
    const listen = (port: number, address: string) => new Promise<Server | string>(done => {
      const server = createServer(socket => socket.destroy());
      server.once("error", (error: NodeJS.ErrnoException) => done(error.code ?? "unknown"));
      server.listen(port, address, () => done(server));
    });
    const close = (server: Server) => new Promise(done => server.close(done));
    /** A port that is free on this address can belong to another program on loopback, which the selector then finds. */
    const listenOnlyOn = async (address: string): Promise<Server | null> => {
      for (;;) {
        const server = await listen(0, address);
        // An address can be listed and still be on its way in or out.
        if (typeof server === "string") return null;
        const others = await Promise.all(["127.0.0.1", "::1"].map(loopback => listen((server.address() as AddressInfo).port, loopback)));
        for (const other of others) if (typeof other !== "string") await close(other);
        if (!others.includes("EADDRINUSE")) return server;
        await close(server);
      }
    };
    for (const address of outside) {
      const server = await listenOnlyOn(address);
      if (!server) continue;
      const { port } = server.address() as AddressInfo;
      try {
        for (const [file, wildcard] of [["config.json", "0.0.0.0"], ["config.json", "::"], ["config.json", "*"], ["runtime-port.json", "0.0.0.0"], ["runtime-port.json", "[::]"]] as const) {
          begin(file, { port, hostname: wildcard });
          const { code, output } = await startAsync(runtime);
          expect([address, file, wildcard, code]).toEqual([address, file, wildcard, 75]);
          expect(output).toContain("port " + port + " is in use");
        }
        // A proxy that is told to listen on loopback only is not the one out there.
        begin("config.json", { port });
        const { code, output } = await startAsync(runtime);
        expect([address, code, fx.version(), output]).toEqual([address, 0, "1.0.0", expect.stringContaining("is back in place")]);
      } finally { await close(server); }
    }
    for (const wildcard of ["0.0.0.0", "::"]) {
      // A port that this user may open, because the selector does so where an address neither answers nor refuses.
      const server = createServer();
      const port = await new Promise<number>(done => server.listen(0, "127.0.0.1", () => done((server.address() as AddressInfo).port)));
      await new Promise(done => server.close(done));
      begin("config.json", { port, hostname: wildcard });
      const { code, output } = await startAsync(runtime);
      expect([wildcard, code, fx.version(), output]).toEqual([wildcard, 0, "1.0.0", expect.stringContaining("is back in place")]);
    }
  }, SLOW);

  // Bun does not hand a replaced builtin to other modules. listeningPorts itself is tested under Bun in update-selector.test.ts.
  test.skipIf(process.platform !== "linux" || name !== "node")("a list of listening ports with a damaged row proves nothing", () => {
    const damage = join(fx.base, "damage.mjs");
    writeFileSync(damage, [
      'import fs from "node:fs";', 'import { syncBuiltinESMExports } from "node:module";', "const read = fs.readFileSync;",
      'fs.readFileSync = (path, ...rest) => { const text = read(path, ...rest); return path === "/proc/net/tcp" ? text + (process.env.OCX_TEST_ROW ? process.env.OCX_TEST_ROW + "\\n" : "") : text; };',
      "syncBuiltinESMExports();",
    ].join("\n") + "\n");
    const preload = { NODE_OPTIONS: "--import " + pathToFileURL(damage).href };
    fx.slot("vacant");
    writeFileSync(join(fx.home, "config.json"), JSON.stringify({ port: 1, hostname: "0.0.0.0" }));
    const before = fx.writeJournal({ phase: "rolling_back", step: "parked", rollbackPrepared: 1 });
    const short = (state: string) => "  99: 0200007F:270F 0100007F:0001 " + state + " 00000000:00000000 00:00000000 00000000  1000        0 1 1 0000000000000000";
    for (const row of [short("01"), short("0A"), "  99: 0200007F:00", "  99: 0200007F:0001 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 corrupt-tail", "  99: 0200007F:0001 00000000:0000 FF 00000000:00000000 00:00000000 00000000  1000        0 1 1 0 100 0 0 10 0"]) {
      expect([row, start(runtime, { ...preload, OCX_TEST_ROW: row })]).toMatchObject([row, { code: 75, output: expect.stringContaining("cannot be read") }]);
      expect([fx.version(), journalText()]).toEqual([null, before]);
    }
    expect(start(runtime, preload).code).toBe(0);
    expect(fx.version()).toBe("1.0.0");
  }, SLOW);

  test("repair says so when it cannot read the update record", () => {
    fx.slot("vacant");
    const repair = () => spawnSync(runtime, [selector, "repair"], { cwd: fx.base, encoding: "utf8", env: env() });
    fx.writeJournal({ schema: 2 });
    for (const text of [journalText(), "{", "[]", ""]) {
      writeFileSync(fx.journalPath, text);
      expect([text, repair()]).toMatchObject([text, { status: 1, stderr: expect.stringContaining("cannot be read") }]);
      expect(journalText()).toBe(text);
    }
    rmSync(fx.journalPath);
    expect(repair()).toMatchObject({ status: 0, stderr: expect.stringContaining("no interrupted update") });
  }, SLOW);

  test("a worker stopped while it waits for a state restore still means safe mode", () => {
    const hang = join(fx.base, "hang.mjs");
    // The wait between two looks at the restore never returns, or ends the worker.
    writeFileSync(hang, 'if (process.argv.includes("--worker")) Atomics.wait = () => { if (process.env.OCX_TEST_CRASH) process.exit(9); for (;;) {} };\n');
    const preload = name === "node" ? { NODE_OPTIONS: "--import " + pathToFileURL(hang).href } : bunPreload(hang);
    const before = fx.writeJournal({ phase: "rolling_back", owner: liveOwner(), snapshot: fx.writeSnapshot("in-progress") });
    for (const crash of [{}, { OCX_TEST_CRASH: "1" }]) {
      expect(start(runtime, { ...preload, ...crash, OCX_SELECTOR_TIMEOUT_MS: "3000" }).code).toBe(75);
      expect(journalText()).toBe(before);
    }
  }, SLOW);

  test.skipIf(name === "bun")("a port that can neither be dialed nor bound counts as in use when the addresses of the machine cannot be listed", () => {
    const damage = join(fx.base, "no-addresses.mjs");
    writeFileSync(damage, 'import { syncBuiltinESMExports } from "node:module"; import os from "node:os"; import net from "node:net"; import { EventEmitter } from "node:events";\n'
      + 'const failing = () => { const one = new EventEmitter(); one.destroy = one.close = () => {}; one.listen = () => one; setImmediate(() => one.emit("error", Object.assign(new Error("fixture"), { code: "EHOSTUNREACH" }))); return one; };\n'
      + 'net.connect = failing; net.createServer = failing; os.networkInterfaces = () => { throw new Error("fixture"); }; syncBuiltinESMExports();\n');
    fx.slot("vacant");
    fx.writeJournal({ phase: "rolling_back", step: "parked", rollbackPrepared: 1 });
    writeFileSync(join(fx.home, "config.json"), JSON.stringify({ port: 1, hostname: "127.0.0.1" }));
    expect(start(runtime, { NODE_OPTIONS: "--import " + pathToFileURL(damage).href })).toMatchObject({ code: 75, output: expect.stringContaining("is in use or gave no answer") });
    expect(fx.version()).toBeNull();
  }, SLOW);

  test("a worker stopped while it waits for the lock means safe mode when a proof or an unfinished restore stands", () => {
    const hang = join(fx.base, "hang.mjs");
    writeFileSync(hang, 'if (process.argv.includes("--worker")) Atomics.wait = () => { if (process.env.OCX_TEST_CRASH) process.exit(9); for (;;) {} };\n');
    const preload = name === "node" ? { NODE_OPTIONS: "--import " + pathToFileURL(hang).href } : bunPreload(hang);
    // Waiting for a lock that somebody else has is where this worker hangs.
    const holder = liveOwner();
    writeFileSync(join(fx.update, "journal.lock"), JSON.stringify({ schema: 1, kind: "update", home: fx.home, pid: holder.pid, startId: holder.startId, ownerScope: ownerScope(), token: randomUUID(), acquiredAt: 1, expiresAt: 2 }));
    const snapshot = fx.writeSnapshot("in-progress");
    for (const [fields, code] of [[{ rollbackPrepared: 1 }, 75], [{ snapshot }, 75], [{ rollbackPrepared: 0 }, 0], [{}, 0]] as const) for (const crash of [{}, { OCX_TEST_CRASH: "1" }]) {
      // One that is there counts, whether the record names it or not.
      if ("snapshot" in fields) fx.writeSnapshot("in-progress"); else rmSync(snapshot, { recursive: true, force: true });
      const before = fx.writeJournal({ phase: "rolling_back", step: "before-park", ...fields });
      expect([fields, crash, start(runtime, { ...preload, ...crash, OCX_SELECTOR_TIMEOUT_MS: "2000" }).code]).toEqual([fields, crash, code]);
      expect(journalText()).toBe(before);
    }
  }, SLOW);

  test("ends in time with code 0 although its worker hangs in a synchronous loop", () => {
    const hang = join(fx.base, "hang.mjs");
    writeFileSync(hang, 'if (process.argv.includes("--worker")) for (;;) {}\n');
    fx.slot("vacant");
    const before = fx.writeJournal();
    const options = name === "node" ? { NODE_OPTIONS: "--import " + pathToFileURL(hang).href } : bunPreload(hang);
    const began = performance.now();
    const result = start(runtime, { ...options, OCX_SELECTOR_TIMEOUT_MS: "1500" });
    const took = performance.now() - began;
    expect(result).toMatchObject({ code: 0, output: expect.stringContaining("took too long") });
    expect(took).toBeGreaterThan(1_300);
    expect(took).toBeLessThan(15_000);
    expect(journalText()).toBe(before);
  }, SLOW);

  test("a manual repair needs no arguments and tells what it did", () => {
    const repair = () => {
      const result = spawnSync(runtime, [selector, "repair"], { cwd: fx.base, encoding: "utf8", env: env() });
      return { code: result.status, output: result.stderr };
    };
    expect(repair()).toMatchObject({ code: 0, output: expect.stringContaining("no interrupted update") });
    fx.writeJournal();
    expect(repair()).toMatchObject({ code: 0, output: expect.stringContaining("ocx start") });
    expect(fx.readJournal().phase).toBe("swapped");
    fx.writeJournal({ owner: liveOwner() });
    expect(repair()).toMatchObject({ code: 1, output: expect.stringContaining("PID " + process.pid) });
    fx.slot("vacant");
    fx.writeJournal();
    expect(repair()).toMatchObject({ code: 0, output: expect.stringContaining("1.0.0 is back in place") });
    fx.slot("vacant");
    fx.writeJournal();
    expect(repair()).toMatchObject({ code: 1, output: expect.stringContaining(fx.live) });
    expect(spawnSync(runtime, [selector, "repair", "--what"], { env: env() }).status).toBe(1);
    expect(spawnSync(runtime, [selector, "start", "--what"], { env: env() }).status).toBe(0);
  }, SLOW);

  test("two selectors at once restore exactly once", async () => {
    fx.slot("vacant");
    fx.writeJournal();
    const codes = await Promise.all(Array.from({ length: 4 }, () => new Promise(done => {
      spawn(runtime, [selector, "start", "--home", fx.home, "--root", fx.live], { stdio: "ignore", env: env() }).once("exit", done);
    })));
    expect(codes).toEqual([0, 0, 0, 0]);
    expect(fx.version()).toBe("1.0.0");
    expect(fx.readJournal()).toMatchObject({ phase: "cancelled", owner: { epoch: 1 } });
    expect(leftovers()).toEqual([]);
  }, SLOW);

  // A power loss at every write, sync and rename. The driver imports the copy and kills itself there.
  const driver = (withHook: boolean) => [
    'import { fsyncSync, renameSync, writeFileSync } from "node:fs";',
    'import { runSelector } from "./selector.mjs";',
    "const [home, root, limit] = process.argv.slice(2);",
    "let left = Number(limit);",
    'const point = () => { if (left-- === 0) process.kill(process.pid, "SIGKILL"); };',
    "const around = operation => (...args) => { point(); const result = operation(...args); point(); return result; };",
    "const io = { rename: around(renameSync), write: around(writeFileSync), fsync: around(fsyncSync) };",
    withHook ? "const prepareRollback = () => ({ ok: true });" : "const prepareRollback = undefined;",
    "const result = await runSelector({ home, root, io, prepareRollback });",
    "console.log(result.outcome);",
    "process.exit(result.code);",
  ].join("\n");
  for (const [title, phase, slot, withHook, deadLock] of [
    ["an interrupted swap", "activating", "vacant", false, false], ["a rollback with the hook", "rolling_back", "new", true, false],
    ["a swap whose lock and takeover were left by dead processes", "activating", "vacant", false, true],
  ] as const) {
    // The driver is the process that changes things, and on macOS that is never Node.
    test.skipIf(handsOver)("a kill at any point of " + title + " loses nothing and the next start finishes", () => {
      let killed = 0;
      for (let limit = 0; ; limit += 1) {
        fx.cleanup();
        fx = createSelectorFixture();
        selector = fx.installSelector();
        const entry = join(fx.update, "driver.mjs");
        writeFileSync(entry, driver(withHook));
        fx.slot(slot);
        fx.writeJournal({ phase });
        if (deadLock) fx.writeDeadLock();
        const drive = (at: number) => spawnSync(runtime, [entry, fx.home, fx.live, String(at)], { encoding: "utf8", env: env() });
        const first = drive(limit);
        const present = () => [fx.live, fx.previous, fx.failed].map(path => fx.version(path)).filter(Boolean).sort();
        const versions = slot === "new" ? ["1.0.0", "2.0.0"] : ["1.0.0"];
        expect(present()).toEqual(versions);
        if (first.status === 0) { expect(first.stdout.trim()).toBe("restored"); break; }
        killed += 1;
        const next = withHook ? drive(-1) : spawnSync(runtime, [selector, "start", "--home", fx.home, "--root", fx.live], { encoding: "utf8", env: env() });
        expect([limit, next.status, next.stderr]).toEqual([limit, 0, withHook ? "" : expect.any(String)]);
        expect(fx.version()).toBe("1.0.0");
        expect(present()).toEqual(versions);
        expect(["cancelled", "closed"]).toContain(fx.readJournal().phase);
        // Killed after the last record: the lock of the dead process stays for the next updater, which takes it over.
        const lock = join(fx.update, "journal.lock");
        if (existsSync(lock)) expect(() => process.kill(JSON.parse(readFileSync(lock, "utf8")).pid, 0)).toThrow("ESRCH");
        expect(readdirSync(fx.update).filter(name => name.includes(".takeover."))).toEqual([]);
      }
      // A lock, two intents and one move at least, each with a kill before and after.
      expect(killed).toBeGreaterThan(12);
    }, 180_000);
  }
});

// macOS is simulated: Node believes it runs there, so it cannot read its start identity and looks for a Bun.
describe.skipIf(process.platform !== "linux" || !node)("Node on macOS with a dead lock and a standing proof", () => {
  test("only a Bun that decides lets the service start", () => {
    const shim = join(fx.base, "darwin.mjs");
    writeFileSync(shim, 'Object.defineProperty(process, "platform", { value: "darwin" });\n');
    const bun = (root: string) => join(root, "node_modules", "bun", "bin", "bun.exe");
    const scope = { host: createHash("sha256").update("darwin\0" + hostname()).digest("hex").slice(0, 32) };
    const before = fx.writeJournal({ phase: "rolling_back", step: "parked", rollbackPrepared: 1, owner: { pid: deadPid(), startId: null, epoch: 1 } });
    writeFileSync(join(fx.update, "journal.lock"), JSON.stringify({ schema: 1, kind: "update", home: fx.home, pid: deadPid(), startId: null, ownerScope: scope, token: randomUUID(), acquiredAt: 1, expiresAt: 2 }));
    rmSync(bun(fx.live));
    rmSync(bun(fx.previous));
    const run = () => start(node!, { NODE_OPTIONS: "--import " + pathToFileURL(shim).href });
    expect(run()).toMatchObject({ code: 75, output: expect.stringContaining("was not started") });
    for (const [behavior, code] of [["exit 0", 0], ["exit 75", 75], ["exit 1", 75], ["kill -9 $$", 75]] as const) {
      writeFileSync(bun(fx.live), "#!/bin/sh\n" + behavior + "\n");
      chmodSync(bun(fx.live), 0o755);
      truncateSync(bun(fx.live), 2_000_000);
      expect([behavior, run().code]).toEqual([behavior, code]);
    }
    // A Bun that does not run or crashes leaves the decision to the next one.
    writeFileSync(bun(fx.live), "#!/bin/sh\nkill -9 $$\n");
    truncateSync(bun(fx.live), 2_000_000);
    for (const [behavior, code] of [["exit 0", 0], ["exit 75", 75], ["exit 1", 75]] as const) {
      writeFileSync(bun(fx.previous), "#!/bin/sh\n" + behavior + "\n");
      chmodSync(bun(fx.previous), 0o755);
      truncateSync(bun(fx.previous), 2_000_000);
      expect(["next", behavior, run().code]).toEqual(["next", behavior, code]);
    }
    expect(journalText()).toBe(before);
  }, SLOW);
});

describe.skipIf(!posix)("the shell line of a service", () => {
  const ran = () => existsSync(join(fx.base, "ran")) ? readFileSync(join(fx.base, "ran"), "utf8").trim().split("\n") : [];
  /** A program that notes its name and then behaves as told. Bun candidates are padded to pass for the real binary. */
  function program(path: string, label: string, behavior: string): void {
    mkdirSync(dirname(path), { recursive: true });
    rmSync(path, { force: true });
    writeFileSync(path, "#!/bin/sh\necho " + label + " \"$OCX_START_ID\" >> '" + join(fx.base, "ran") + "'\n" + behavior + "\n");
    chmodSync(path, 0o755);
    if (path.endsWith("bun.exe")) truncateSync(path, 2_000_000);
  }
  const existing = () => "echo existing \"$OCX_START_ID\" >> '" + join(fx.base, "ran") + "'; exit 7";
  const line = (nodePath?: string) => posixSelectorInvocation({ home: fx.home, root: fx.live, nodePath, existing: existing() });
  const shell = (text: string) => spawnSync("/bin/sh", ["-c", text], { cwd: fx.base, encoding: "utf8", env: env() });
  const labels = () => ran().map(entry => entry.split(" ")[0]);
  const bun = (root: string) => join(root, "node_modules", "bun", "bin", "bun.exe");
  let recorded: string;
  beforeEach(() => {
    recorded = join(fx.base, "recorded-node");
    program(bun(fx.live), "installed", "exit 0");
    program(bun(fx.previous), "preserved", "exit 0");
    program(recorded, "node", "exit 0");
  });

  test("tries the installed Bun, the preserved Bun and the recorded Node, then runs the existing line anyway", () => {
    const order: (string | undefined)[][] = [];
    const next = (change: () => void) => { change(); rmSync(join(fx.base, "ran"), { force: true }); expect(shell(line(recorded)).status).toBe(7); order.push(labels()); };
    next(() => {});
    next(() => program(bun(fx.live), "installed", "exit 139"));
    next(() => truncateSync(bun(fx.live), 50));
    next(() => rmSync(bun(fx.previous)));
    next(() => rmSync(recorded));
    expect(order).toEqual([
      ["installed", "existing"], ["installed", "preserved", "existing"], ["preserved", "existing"], ["node", "existing"], ["existing"],
    ]);
  }, SLOW);

  test("a Bun that is no whole binary is passed over, a small Node launcher is not", () => {
    const own = join(fx.base, "bun");
    program(own, "own", "exit 0");
    const command = posixSelectorInvocation({ home: fx.home, root: fx.live, nodePath: recorded, installedBun: own, existing: existing() });
    rmSync(bun(fx.previous));
    expect(shell(command).status).toBe(7);
    expect(labels()).toEqual(["node", "existing"]);
    truncateSync(own, 2_000_000);
    rmSync(join(fx.base, "ran"));
    expect(shell(command).status).toBe(7);
    expect(labels()).toEqual(["own", "existing"]);
  }, SLOW);

  test("the backup of a first update provides the runtime when the slot is empty and no Node is recorded", () => {
    const container = join(fx.scope, ".ocx-backup-2026-12-28T00-00-00-000Z");
    mkdirSync(container);
    renameSync(fx.previous, join(container, "opencodex"));
    rmSync(fx.live, { recursive: true });
    expect(shell(line()).status).toBe(7);
    expect(labels()).toEqual(["preserved", "existing"]);
  }, SLOW);

  test("a missing or broken selector file never keeps the service from starting", () => {
    rmSync(selector);
    expect(shell(line()).status).toBe(7);
    expect(labels()).toEqual(["existing"]);
    writeFileSync(selector, "this is not JavaScript (");
    rmSync(bun(fx.live));
    symlinkSync(process.execPath, bun(fx.live));
    expect(shell(line()).status).toBe(7);
    rmSync(fx.home, { recursive: true });
    expect(shell(line()).status).toBe(7);
  }, SLOW);

  test("a log that cannot be opened does not keep the selector from running, and one that can gets its messages", () => {
    program(bun(fx.live), "installed", "echo message >&2; exit 0");
    const logged = (log: string) => shell(posixSelectorInvocation({ home: fx.home, root: fx.live, log, existing: existing() }));
    expect(logged(join(fx.base, "missing", "service.log"))).toMatchObject({ status: 7, stderr: expect.stringContaining("message") });
    expect(logged(join(fx.base, "service.log"))).toMatchObject({ status: 7, stderr: "" });
    expect(readFileSync(join(fx.base, "service.log"), "utf8")).toBe("message\n");
    expect(labels()).toEqual(["installed", "existing", "installed", "existing"]);
  }, SLOW);

  test("folders with a tab, a line break or a quotation mark in their names work", () => {
    const base = join(fx.base, "a\tb\nc'd\"e"), scope = join(base, "node_modules", "@bitkyc08"), live = join(scope, "opencodex"), previous = join(scope, ".ocx-lkg-1.0.0");
    const home = join(base, "home");
    mkdirSync(scope, { recursive: true });
    // The Bun in this tree is no program, so the recorded runtime does the work.
    writeTree(previous, "1.0.0");
    renameSync(fx.home, home);
    writeFileSync(join(home, "update", "journal.json"), JSON.stringify({ schema: 1, kind: "update", manager: "npm", attempt: fx.attempt, revision: 1, phase: "activating", snapshotPolicy: "not-required",
      startAttempts: [], from: { ...fx.from, root: previous, identity: folderIdentity(previous) }, to: { ...fx.to, root: live } }), { mode: 0o600 });
    const result = shell(posixSelectorInvocation({ home, root: live, nodePath: process.execPath, log: join(home, "service.log"), launcher: join(live, "bin", "ocx.mjs"), existing: existing() }));
    expect([result.status, readFileSync(join(home, "service.log"), "utf8"), fx.version(live)]).toEqual([7, expect.stringContaining("1.0.0 is back in place"), "1.0.0"]);
  }, SLOW);

  test("the selector and the started process share one id that differs per launch", () => {
    shell(line());
    shell(line());
    const ids = ran().map(entry => entry.split(" ")[1]!);
    expect(ids[0]).toMatch(/^[0-9a-f]{32}$/);
    expect([ids[1], ids[3]]).toEqual([ids[0]!, ids[2]!]);
    expect(ids[0]).not.toBe(ids[2]);
  }, SLOW);

  test("code 75 starts safe mode with the same runtime and never the existing line", () => {
    program(bun(fx.live), "installed", "exit 75");
    const refused = shell(line());
    expect(refused).toMatchObject({ status: 75, stderr: expect.stringContaining("not started") });
    expect(labels()).toEqual(["installed"]);
    writeFileSync(join(fx.update, "safe-mode.mjs"), "");
    program(bun(fx.live), "installed", 'case "$1" in *safe-mode.mjs) exit 0;; esac; exit 75');
    expect(shell(line()).status).toBe(0);
    program(bun(fx.live), "installed", 'case "$1" in *safe-mode.mjs) exit 3;; esac; exit 75');
    expect(shell(line()).status).toBe(75);
    expect(labels()).toEqual(Array(5).fill("installed"));
  }, SLOW);

  test("a real Bun repairs an empty slot before the existing line runs", () => {
    // The slot is empty, so the preserved Bun has to do it. A symlinked binary keeps the fixture small.
    rmSync(fx.live, { recursive: true });
    rmSync(fx.previous, { recursive: true });
    writeTree(fx.previous, "1.0.0");
    copyFileSync(process.execPath, bun(fx.previous));
    fx.writeJournal({ from: { ...fx.from, identity: folderIdentity(fx.previous) } });
    const result = shell(line());
    expect(result.stderr).toContain("1.0.0 is back in place");
    expect(result.status).toBe(7);
    expect(fx.version()).toBe("1.0.0");
    expect(statSync(bun(fx.live)).size).toBeGreaterThan(1_000_000);
    expect(labels()).toEqual(["existing"]);
  }, SLOW);

  test("an interrupted state restore keeps the existing line from running", () => {
    rmSync(bun(fx.live));
    copyFileSync(process.execPath, bun(fx.live));
    fx.writeJournal({ phase: "rolling_back", snapshot: fx.writeSnapshot("in-progress") });
    expect(shell(line())).toMatchObject({ status: 75, stderr: expect.stringContaining("half-restored") });
    expect(labels()).toEqual([]);
  }, SLOW);
});

describe.skipIf(posix)("the batch lines of the Windows wrapper", () => {
  function wrapper(): string {
    const lines = windowsSelectorLines({ home: fx.home, root: fx.live, nodePath: node ?? undefined });
    const path = join(fx.base, "wrapper.cmd");
    writeFileSync(path, [
      "@echo off", ":loop", "if defined OCX_TEST_SEEN exit /b 9", 'set "OCX_TEST_SEEN=1"', ...lines.before,
      "echo existing %OCX_START_ID%", "exit /b 7", ":stopped", "exit /b 0", ...lines.routines,
    ].join("\r\n") + "\r\n");
    return path;
  }
  const batch = () => spawnSync("cmd.exe", ["/d", "/s", "/c", '""' + wrapper() + '""'], { encoding: "utf8", env: env(), windowsVerbatimArguments: true });

  test("the recorded Node repairs an empty slot, then the existing line runs", () => {
    fx.slot("vacant");
    rmSync(join(fx.previous, "node_modules", "bun"), { recursive: true });
    writeFileSync(join(fx.previous, "package.json"), JSON.stringify({ version: "1.0.0", dependencies: { zod: "1" } }));
    fx.writeJournal({ from: { ...fx.from, identity: folderIdentity(fx.previous) } });
    expect(batch()).toMatchObject({ status: 7, stdout: expect.stringContaining("existing ") });
    expect(fx.version()).toBe("1.0.0");
  }, SLOW);

  test("code 75 goes round the loop instead of running the existing line", () => {
    fx.slot("vacant");
    rmSync(fx.previous, { recursive: true });
    fx.writeJournal();
    const result = batch();
    expect(result.status).toBe(9);
    expect(result.stdout).not.toContain("existing ");
  }, SLOW);
});
