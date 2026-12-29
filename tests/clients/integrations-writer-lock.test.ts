/**
 * The integration writer lock's record, its verdict on a lock it finds, and which files a mutation locks.
 * Contention between real processes: integrations-writer-lock-processes.test.ts.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync,
  utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import "../../src/lib/process-holder-native";
import { ownerScope, selfStartIdentity, INIT_PID_NAMESPACE_SCOPE } from "../../src/lib/process-holder.mjs";
import { machineIdentity, ownRecordedOwner, recordedOwnerGone } from "../../src/integrations/writer-lock-machine";
import { ZCODE_STORE_SCHEMA_VERSION } from "../../src/clients/config-export/zcode-store";
import { fileIO } from "../../src/integrations/config-io";
import { INTEGRATION_CLIENTS, INTEGRATION_CLIENT_IDS, type IntegrationClientId } from "../../src/integrations/registry";
import { createIntegrationStateStore, type IntegrationStateStore } from "../../src/integrations/store";
import {
  applyIntegrationCoordinated, disableIntegrationCoordinated, restoreIntegrationCoordinated, type IntegrationWriteInput,
} from "../../src/integrations/writer";
import {
  defaultIntegrationWriterLockSeams, IntegrationWriterLockBusyError, IntegrationWriterLockIOError,
  releaseWriterLockSync, tryHoldWriterLockSync, withIntegrationWriterLock, writerLockHeld, writerLockInUse, type IntegrationWriterLockSeams,
} from "../../src/integrations/writer-lock";
import type { OcxConfig } from "../../src/types";
import { findDeadPid } from "../helpers/dead-pid";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const OWNER = "integration:opencode";
let root: string;
let configPath: string;
let lockPath: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ocx-writer-lock-unit-"));
  configPath = join(root, "config.json");
  lockPath = `${configPath}.lock`;
});
afterEach(() => { removeTreeWithRetry(root); });

/** The real lock on a clock that spends the two-second deadline without waiting for it. */
function fastSeams(overrides: Partial<IntegrationWriterLockSeams> = {}): IntegrationWriterLockSeams {
  let now = 0;
  return { ...defaultIntegrationWriterLockSeams, now: () => now, delay: async ms => { now += ms; }, ...overrides };
}

function record(fields: Record<string, unknown> = {}): string {
  return `${JSON.stringify({
    version: 1, token: crypto.randomUUID(), pid: findDeadPid(), processStartTime: null, pidSpace: ownerScope(),
    ownerScope: OWNER, acquiredAt: "2026-01-01T00:00:00.000Z", ...fields,
  })}\n`;
}

function plant(text: string, ageMs = 0, path = lockPath): void {
  writeFileSync(path, text, { mode: 0o600 });
  const at = new Date(Date.now() - ageMs);
  utimesSync(path, at, at);
}

const enter = (seams = fastSeams()) => withIntegrationWriterLock(configPath, OWNER, async () => "entered", seams);

async function expectHeld(seams?: IntegrationWriterLockSeams): Promise<void> {
  const before = readFileSync(lockPath, "utf8");
  await expect(enter(seams)).rejects.toBeInstanceOf(IntegrationWriterLockBusyError);
  expect(readFileSync(lockPath, "utf8")).toBe(before);
  expect(existsSync(`${lockPath}.takeover`)).toBe(false);
}

/** This process's creation identity with another start time: what a reused PID looks like. */
function anotherStartTime(): string {
  const own = selfStartIdentity();
  if (own === undefined) throw new Error("this platform must report a process start time under Bun");
  const [platform, second] = own.split(":");
  if (platform === "linux") return `linux:${second}:1`;
  return platform === "darwin" ? "darwin:1:0" : "win32:621355968000000001";
}

const MINUTE = 60_000;

describe("the lock record", () => {
  test("names its holder by PID, start time and PID space, and is gone after the transaction", async () => {
    let text = "";
    await withIntegrationWriterLock(configPath, OWNER, async () => {
      text = readFileSync(lockPath, "utf8");
      expect(readdirSync(root)).toEqual(["config.json.lock"]);
      if (process.platform !== "win32") expect(statSync(lockPath).mode & 0o777).toBe(0o600);
    });
    expect(text.endsWith("}\n")).toBe(true);
    const value = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(value)).toEqual([
      "version", "token", "pid", "processStartTime", "pidSpace", "machine", "ownerScope", "acquiredAt",
    ]);
    expect(value).toMatchObject({ version: 1, pid: process.pid, ownerScope: OWNER, pidSpace: ownerScope(), machine: machineIdentity() });
    // A small container has none. macOS and Windows always do.
    if (process.platform !== "linux" || value.machine !== null) expect(value.machine).toMatch(/^[0-9a-f]{32}$/);
    expect(value.processStartTime).toBe(selfStartIdentity()!);
    expect(readdirSync(root)).toEqual([]);
  });

  test("a lock someone replaced by hand is not released by its former holder", async () => {
    const other = record({ pid: process.pid, processStartTime: selfStartIdentity() });
    await withIntegrationWriterLock(configPath, OWNER, async () => { writeFileSync(lockPath, other); }, fastSeams());
    expect(readFileSync(lockPath, "utf8")).toBe(other);
  });
});

describe("a lock found in place", () => {
  test("is recovered at once when its PID no longer exists", async () => {
    plant(record());
    const seams = fastSeams({ delay: async () => { throw new Error("recovery must not wait"); } });
    expect(await enter(seams)).toBe("entered");
    expect(readdirSync(root)).toEqual([]);
  });

  test("is held by a live process with the recorded start time, however old it is", async () => {
    plant(record({ pid: process.pid, processStartTime: selfStartIdentity() }), 24 * 60 * MINUTE);
    await expectHeld();
  });

  test("is recovered when its PID now names a process with another start time", async () => {
    plant(record({ pid: process.pid, processStartTime: anotherStartTime() }));
    expect(await enter()).toBe("entered");
  });

  test("is held when a live PID has no recorded start time", async () => {
    plant(record({ pid: process.pid, processStartTime: null }), 60 * MINUTE);
    await expectHeld();
  });

  test("is held when the PID was issued in another PID space", async () => {
    plant(record({ pidSpace: { ...ownerScope(), host: "0".repeat(32) } }), 60 * MINUTE);
    await expectHeld();
  });

  describe("on a home that several machines share", () => {
    // The initial PID namespace has the same number on every machine, and the host name can be the same too.
    const scope = { host: "h".repeat(32), network: "n".repeat(32), pidNamespace: INIT_PID_NAMESPACE_SCOPE };
    const here = { ...scope, boot: "b".repeat(32) }, elsewhere = { ...scope, boot: "c".repeat(32) }, named = { host: scope.host };
    const on = (machine: string | null, ownScope: object = here) => fastSeams({ machine: () => machine, holder: { ownScope: ownScope as typeof here } });

    test.each([
      ["another machine", { machine: "2", pidSpace: elsewhere }, "1", here],
      ["a machine without an ID in another boot", { machine: null, pidSpace: elsewhere }, "1", here],
      ["an unknown machine, and this one has no ID", { machine: null, pidSpace: elsewhere }, null, here],
      ["another machine, on a system that records only the host name", { machine: "2", pidSpace: named }, "1", named],
      ["a machine without an ID, on a system that records only the host name", { machine: null, pidSpace: named }, null, named],
    ] as const)("the lock of %s stays, although its PID is unused here", async (_whose, fields, own, ownScope) => {
      plant(record(fields), 60 * MINUTE);
      await expectHeld(on(own, ownScope));
    });

    test.each([
      ["this machine before a restart", { machine: "1", pidSpace: elsewhere }, "1", here],
      ["this boot, without a machine ID", { machine: null, pidSpace: here }, null, here],
      ["this machine, on a system that records only the host name", { machine: "1", pidSpace: named }, "1", named],
      ["an older version, which names no machine", { pidSpace: elsewhere }, "1", here],
    ] as const)("the lock of %s is recovered", async (_whose, fields, own, ownScope) => {
      plant(record(fields));
      expect(await enter(on(own, ownScope))).toBe("entered");
    });
  });

  test("reading the machine ID starts no program, and its time does not count as waiting", async () => {
    const spawn = spyOn(Bun, "spawnSync");
    try { machineIdentity(); expect(spawn).not.toHaveBeenCalled(); } finally { spawn.mockRestore(); }
    plant(record({ pid: process.pid, processStartTime: selfStartIdentity() }));
    let now = 0, waits = 0, reads = 0;
    const slow = { ...defaultIntegrationWriterLockSeams, now: () => now, delay: async (ms: number) => { now += ms; if (++waits === 2) rmSync(lockPath); },
      machine: () => { if (++reads === 1) now += 5_000; return machineIdentity(); } };
    expect(await enter(slow)).toBe("entered");
    expect(waits).toBe(2);
  });

  test("a recovery record of another machine is not judged here, and one of an unknown machine is", () => {
    const pid = findDeadPid(), owner = { pid, ownerScope: ownerScope() };
    expect(ownRecordedOwner()).toMatchObject({ pid: process.pid, machine: machineIdentity() });
    expect(recordedOwnerGone(ownRecordedOwner())).toBe(false);
    expect(recordedOwnerGone({ ...owner, machine: "1" }, "2")).toBe(false);
    expect(recordedOwnerGone({ ...owner, machine: "1" }, "1")).toBe(true);
    for (const machine of [null, undefined]) expect(recordedOwnerGone({ ...owner, machine }, "1")).toBe(true);
    expect(recordedOwnerGone({ ...owner, machine: "1" }, null)).toBe(true);
  });

  test("is held when a newer version wrote it", async () => {
    plant(record({ version: 2 }), 60 * MINUTE);
    await expectHeld();
  });

  test("a bare PID is recovered only when it is unused and past the grace period", async () => {
    plant(`${findDeadPid()}\n`);
    await expectHeld();
    plant(`${process.pid}\n`, 60 * MINUTE);
    await expectHeld();
    plant(`${findDeadPid()}\n`, 9 * MINUTE);
    await expectHeld();
    plant(`${findDeadPid()}\n`, 11 * MINUTE);
    expect(await enter()).toBe("entered");
  });

  for (const [name, text] of [["empty", ""], ["truncated", '{"version":1,"tok'], ["PID without its newline", "42"]] as const) {
    test(`${name}: held while it may still be written, recovered once it is too old for that`, async () => {
      plant(text, MINUTE);
      await expectHeld();
      plant(text, 11 * MINUTE);
      expect(await enter()).toBe("entered");
    });
  }

  test("a version 1 record without a PID space is not trusted to release a live PID", async () => {
    plant(record({ pid: process.pid, pidSpace: undefined }), 60 * MINUTE);
    await expectHeld();
  });

  test.skipIf(process.platform === "win32")("is held when another user owns it", async () => {
    plant(record());
    const uid = process.geteuid!();
    const geteuid = spyOn(process, "geteuid").mockImplementation(() => uid + 1);
    try { await expectHeld(); } finally { geteuid.mockRestore(); }
    expect(await enter()).toBe("entered");
  });

  test("something that is not a regular file is never removed", async () => {
    mkdirSync(lockPath);
    await expect(enter()).rejects.toBeInstanceOf(IntegrationWriterLockBusyError);
    expect(lstatSync(lockPath).isDirectory()).toBe(true);
    if (process.platform === "win32") return;
    rmSync(lockPath, { recursive: true });
    const target = join(root, "target");
    writeFileSync(target, record());
    symlinkSync(target, lockPath);
    await expect(enter()).rejects.toBeInstanceOf(IntegrationWriterLockBusyError);
    expect(lstatSync(lockPath).isSymbolicLink()).toBe(true);
    expect(existsSync(target)).toBe(true);
  });
});

describe("taking over an abandoned lock", () => {
  test("a contender that decided before another one recovered the lock leaves the new holder alone", async () => {
    plant(record());
    let letHolderLeave!: () => void;
    const leaving = new Promise<void>(resolve => { letHolderLeave = resolve; });
    let holder: Promise<unknown> | undefined;
    const events: string[] = [];
    // The slow contender has already judged the lock abandoned when it creates its claim. Another writer recovers the
    // lock and enters in exactly that gap.
    const slow = fastSeams({
      writeFile: async (path, payload, options) => {
        if (path.endsWith(".takeover") && !holder) {
          await new Promise<void>(entered => {
            holder = withIntegrationWriterLock(configPath, OWNER, async () => {
              events.push("holder in");
              entered();
              await leaving;
              events.push("holder out");
            }, fastSeams());
          });
        }
        await defaultIntegrationWriterLockSeams.writeFile(path, payload, options);
      },
      delay: async () => { letHolderLeave(); await holder; },
    });
    await withIntegrationWriterLock(configPath, OWNER, async () => { events.push("slow in"); }, slow);
    expect(events).toEqual(["holder in", "holder out", "slow in"]);
    expect(readdirSync(root)).toEqual([]);
  });

  test("a lock and its claims left by dead processes are recovered without any waiting time", async () => {
    let waited = 0;
    const seams = fastSeams({ waitLeftMs: () => 0, delay: async ms => { waited += ms; } });
    for (const claims of [0, 1, 2]) {
      for (let depth = 0; depth <= claims; depth++) plant(record(), 0, lockPath + ".takeover".repeat(depth));
      expect(await enter(seams), `${claims} claims`).toBe("entered");
      expect(readdirSync(root), `${claims} claims`).toEqual([]);
    }
    expect(waited).toBe(0);
    // A live holder is still reported at once.
    plant(record({ pid: process.pid, processStartTime: selfStartIdentity() ?? null }));
    await expectHeld(seams);
    expect(waited).toBe(0);
  });

  test("a claim left by a dead contender is recovered like any other lock", async () => {
    plant(record());
    plant(record(), 0, `${lockPath}.takeover`);
    plant(record(), 0, `${lockPath}.takeover.takeover`);
    expect(await enter()).toBe("entered");
    expect(readdirSync(root)).toEqual([]);
  });

  test("a live contender's claim keeps everyone else from removing the lock", async () => {
    const abandoned = record();
    plant(abandoned);
    const claim = record({ pid: process.pid, processStartTime: selfStartIdentity() });
    plant(claim, 0, `${lockPath}.takeover`);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(enter()).rejects.toBeInstanceOf(IntegrationWriterLockBusyError);
      // Clearing only the lock would leave the claim to block the next recovery, so the message names both.
      expect(String(warn.mock.calls.at(-1)?.[0])).toContain(`${lockPath}.takeover (process ${process.pid})`);
    } finally { warn.mockRestore(); }
    expect(readFileSync(lockPath, "utf8")).toBe(abandoned);
    expect(readFileSync(`${lockPath}.takeover`, "utf8")).toBe(claim);
  });

  test("a lock this process failed to remove does not block it for the rest of its life", async () => {
    const failing = fastSeams({ removeFile: async () => { throw Object.assign(new Error("busy"), { code: "EBUSY" }); } });
    await expect(enter(failing)).rejects.toBeInstanceOf(IntegrationWriterLockIOError);
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({ pid: process.pid });
    expect(await enter()).toBe("entered");
    expect(readdirSync(root)).toEqual([]);
  });
});

describe("a create that fails after it made the lock", () => {
  for (const code of ["EEXIST", "EIO"]) {
    test(`${code} is not contention when the lock carries our token`, async () => {
      const seams = fastSeams({
        writeFile: async (path, payload, options) => {
          await defaultIntegrationWriterLockSeams.writeFile(path, payload, options);
          throw Object.assign(new Error("reported late"), { code });
        },
        delay: async () => { throw new Error("our own lock must not be waited for"); },
      });
      expect(await enter(seams)).toBe("entered");
      expect(readdirSync(root)).toEqual([]);
    });
  }
});

const CONFIG = {
  port: 10100, hostname: "127.0.0.1", defaultProvider: "mock",
  providers: { mock: { adapter: "openai-chat", baseUrl: "http://127.0.0.1/v1" } },
} as OcxConfig;

describe("the files a mutation locks", () => {
  let home: string;
  let store: IntegrationStateStore;
  beforeEach(() => {
    home = join(root, "home");
    mkdirSync(home);
    store = createIntegrationStateStore(join(root, "store", "integrations"));
  });

  function input(clientId: IntegrationClientId, extra: Partial<IntegrationWriteInput> = {}): IntegrationWriteInput {
    return {
      clientId, config: CONFIG, port: 10100, env: {}, home, store,
      models: [{ namespaced: "openai/gpt-5.5", provider: "openai", id: "gpt-5.5", contextWindow: 400_000 }], ...extra,
    };
  }

  function recording(): { locks: string[]; seams: IntegrationWriterLockSeams } {
    const locks: string[] = [];
    return {
      locks,
      seams: fastSeams({
        writeFile: async (path, payload, options) => {
          locks.push(path);
          await defaultIntegrationWriterLockSeams.writeFile(path, payload, options);
        },
      }),
    };
  }

  function install(clientId: IntegrationClientId): string {
    const spec = INTEGRATION_CLIENTS[clientId];
    mkdirSync(spec.detectDir({}, home), { recursive: true });
    const path = spec.configPath({}, home);
    mkdirSync(dirname(path), { recursive: true });
    return path;
  }

  for (const clientId of INTEGRATION_CLIENT_IDS) {
    test(`${clientId} takes its config lock for apply and disable`, async () => {
      // Aside's paths come from an account manifest; its profile routes pass them in the same way.
      const detectDir = join(home, "aside-account");
      const extra = clientId === "aside" ? { resolvedPaths: { configPath: join(detectDir, "models.json"), detectDir } } : {};
      if (clientId === "aside") mkdirSync(detectDir);
      const path = extra.resolvedPaths?.configPath ?? install(clientId);
      for (const operation of [applyIntegrationCoordinated, disableIntegrationCoordinated]) {
        const { locks, seams } = recording();
        await operation(input(clientId, extra), { lockSeams: seams });
        expect(locks[0]).toBe(`${path}.lock`);
        expect(readdirSync(dirname(path)).filter(name => name.includes(".lock"))).toEqual([]);
      }
    });
  }

  test("ZCode locks a relocated store even when its own config directory does not exist", async () => {
    const data = join(home, ".zcode");
    const storePath = join(root, "shared", "provider_config.json");
    mkdirSync(data);
    mkdirSync(dirname(storePath));
    const { locks, seams } = recording();
    await disableIntegrationCoordinated(
      input("zcode", { env: { ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: storePath } }), { lockSeams: seams });
    expect(locks).toEqual([`${storePath}.lock`]);
  });

  test("ZCode locks its config file too when an empty relocated store sends the write there", async () => {
    mkdirSync(join(home, ".zcode"));
    const storePath = join(root, "shared", "provider_config.json");
    mkdirSync(dirname(storePath));
    const { locks, seams } = recording();
    const env = { ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: storePath };
    const path = join(home, ".zcode", "v2", "config.json");
    expect(await applyIntegrationCoordinated(input("zcode", { env }), { lockSeams: seams })).toMatchObject({ ok: true, changed: true });
    expect(existsSync(path)).toBe(true);
    expect(locks).toEqual([`${path}.lock`, `${storePath}.lock`]);
  });

  test("two spellings of one ZCode config are one lock", async () => {
    const linked = join(root, "linked-home");
    symlinkSync(home, linked, "junction");
    mkdirSync(join(home, ".zcode"));
    expect((await applyIntegrationCoordinated(input("zcode", { home: linked }))).ok).toBe(true);
    expect(store.readRecords().zcode?.configPath).toBe(join(linked, ".zcode", "v2", "config.json"));
    // ZCode's own setting now names the real directory, while the record keeps the linked spelling.
    writeFileSync(join(home, ".zcode", "v2", "setting.json"), JSON.stringify({ dataBaseDir: home }));
    const { locks, seams } = recording();
    expect(await disableIntegrationCoordinated(input("zcode", { home: linked }), { lockSeams: seams }))
      .toMatchObject({ ok: true, changed: true });
    expect(locks.map(path => basename(path))).toEqual(["config.json.lock", "provider_config.json.lock"]);
    expect(store.readRecords().zcode).toBeUndefined();
  });

  test("an undo locks the file it writes when the client now resolves another one", async () => {
    const directory = dirname(install("kilo"));
    const original = join(directory, "config.json");
    writeFileSync(original, "{}\n");
    expect((await applyIntegrationCoordinated(input("kilo"))).ok).toBe(true);
    expect(store.readRecords().kilo?.configPath).toBe(original);
    expect((await disableIntegrationCoordinated(input("kilo"))).ok).toBe(true);
    const newcomer = join(directory, "kilo.jsonc");
    writeFileSync(newcomer, "{}\n");
    const resolved = INTEGRATION_CLIENTS.kilo.configPath({}, home);
    const { locks, seams } = recording();
    const opId = store.listOperations("kilo")[0]!.opId;
    expect(await restoreIntegrationCoordinated({ ...input("kilo"), opId }, { lockSeams: seams })).toMatchObject({ ok: true });
    expect(locks).toEqual([...new Set([`${resolved}.lock`, `${original}.lock`])]);
    expect(readFileSync(original, "utf8")).toContain("opencodex");
    expect(readFileSync(newcomer, "utf8")).toBe("{}\n");
  });

  test("an undo that brings back a removed client home does it under the lock", async () => {
    const path = install("opencode");
    writeFileSync(path, '{\n  "user_note": "keep"\n}\n');
    expect((await applyIntegrationCoordinated(input("opencode"))).ok).toBe(true);
    removeTreeWithRetry(dirname(path));
    const { locks, seams } = recording();
    const opId = store.listOperations("opencode")[0]!.opId;
    const undo = { ...input("opencode"), opId };
    // A refused undo leaves no home behind.
    expect(await restoreIntegrationCoordinated(undo, { lockSeams: seams })).toMatchObject({ ok: false, reason: "drift_requires_confirm" });
    expect(locks).toEqual([`${path}.lock`]);
    expect(existsSync(dirname(path))).toBe(false);
    expect(await restoreIntegrationCoordinated({ ...undo, confirmDrift: true }, { lockSeams: seams })).toMatchObject({ ok: true });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ user_note: "keep" });
  });

  test("an undo into a removed home is still validated under the lock, as the confirmation saw it", async () => {
    const path = install("opencode");
    expect((await applyIntegrationCoordinated(input("opencode"))).ok).toBe(true);
    const home = INTEGRATION_CLIENTS.opencode.detectDir({}, join(root, "home"));
    const opId = store.listOperations("opencode")[0]!.opId;
    removeTreeWithRetry(home);
    const seen: Array<{ locked: boolean; home: string }> = [];
    const undone = await restoreIntegrationCoordinated({ ...input("opencode"), opId, confirmDrift: true }, {
      lockSeams: fastSeams(),
      revalidate: async frozen => {
        seen.push({ locked: existsSync(`${path}.lock`), home: frozen.io!.statKind(home) });
        return { ok: false, clientId: "opencode", reason: "conflict", state: "conflict", message: "the roster changed" };
      },
    });
    expect(undone).toMatchObject({ ok: false, message: "the roster changed" });
    expect(seen).toEqual([{ locked: true, home: "missing" }]);
    expect(existsSync(home)).toBe(false);
  });

  test("an undo does not bring back a home that went away while it waited, for a client that requires one", async () => {
    const path = install("mcode");
    writeFileSync(path, "user_note: keep\n");
    expect((await applyIntegrationCoordinated(input("mcode"))).ok).toBe(true);
    const opId = store.listOperations("mcode")[0]!.opId;
    const undone = await restoreIntegrationCoordinated({ ...input("mcode"), opId, confirmDrift: true }, {
      lockSeams: fastSeams(), revalidate: async () => { removeTreeWithRetry(dirname(path)); return null; },
    });
    expect(undone).toMatchObject({ ok: false, reason: "unsafe" });
    expect(existsSync(dirname(path))).toBe(false);
  });

  test("a config directory that could not be created once is not created later without the lock", async () => {
    mkdirSync(INTEGRATION_CLIENTS.pi.detectDir({}, home), { recursive: true });
    const path = INTEGRATION_CLIENTS.pi.configPath({}, home);
    const base = store.io();
    let attempts = 0;
    const io = { ...base, mkdirp: (target: string) => {
      if (++attempts === 1) throw Object.assign(new Error("busy directory"), { code: "EPERM" });
      base.mkdirp(target);
    } };
    expect(await applyIntegrationCoordinated(input("pi", { io }))).toMatchObject({ ok: false, reason: "write_failed" });
    expect(existsSync(path)).toBe(false);
    expect((await applyIntegrationCoordinated(input("pi"))).ok).toBe(true);
  });

  test("ZCode does not create a moved data root without the lock after a failed creation", async () => {
    const data = join(home, ".zcode");
    const moved = join(root, "moved");
    mkdirSync(data);
    mkdirSync(join(moved, ".zcode"), { recursive: true });
    const base = store.io();
    let attempts = 0;
    const io = { ...base, mkdirp: (target: string) => {
      if (++attempts === 1) throw Object.assign(new Error("busy directory"), { code: "EPERM" });
      base.mkdirp(target);
    } };
    const applied = await applyIntegrationCoordinated(input("zcode", { io }), {
      revalidate: async () => {
        mkdirSync(join(data, "v2"), { recursive: true });
        writeFileSync(join(data, "v2", "setting.json"), JSON.stringify({ dataBaseDir: moved }));
        return null;
      },
    });
    expect(applied).toMatchObject({ ok: false, reason: "write_failed" });
    expect(existsSync(join(moved, ".zcode", "v2"))).toBe(false);
  });

  test("ZCode locks the data root its settings name when the write happens", async () => {
    const first = install("zcode");
    const moved = join(root, "moved");
    const second = join(moved, ".zcode", "v2", "config.json");
    mkdirSync(dirname(second), { recursive: true });
    const { locks, seams } = recording();
    let validations = 0;
    const applied = await applyIntegrationCoordinated(input("zcode"), {
      lockSeams: seams,
      revalidate: async () => {
        if (++validations === 1) writeFileSync(join(dirname(first), "setting.json"), JSON.stringify({ dataBaseDir: moved }));
        else expect(existsSync(`${second}.lock`)).toBe(true);
        return null;
      },
    });
    expect(applied.ok).toBe(true);
    expect(locks).toContain(`${second}.lock`);
    for (const path of [first, second]) {
      if (existsSync(path)) expect(locks).toContain(`${path}.lock`);
    }
  });

  test("a refused first apply leaves no empty config directory", async () => {
    mkdirSync(INTEGRATION_CLIENTS.pi.detectDir({}, home), { recursive: true });
    const path = INTEGRATION_CLIENTS.pi.configPath({}, home);
    expect(existsSync(dirname(path))).toBe(false);
    const { locks, seams } = recording();
    const refused = await applyIntegrationCoordinated(input("pi"), {
      lockSeams: seams, guard: () => ({ ok: false, clientId: "pi", reason: "conflict", state: "conflict", message: "stopped" }),
    });
    expect(refused).toMatchObject({ ok: false, message: "stopped" });
    expect(locks).toEqual([`${path}.lock`]);
    expect(existsSync(dirname(path))).toBe(false);
    expect((await applyIntegrationCoordinated(input("pi"))).ok).toBe(true);
    expect(existsSync(path)).toBe(true);
  });

  test("a client installed while its apply is validated is still written under the lock", async () => {
    const path = INTEGRATION_CLIENTS.pi.configPath({}, home);
    const { locks, seams } = recording();
    let validations = 0;
    const applied = await applyIntegrationCoordinated(input("pi"), {
      lockSeams: seams,
      revalidate: async () => {
        if (++validations === 1) mkdirSync(INTEGRATION_CLIENTS.pi.detectDir({}, home), { recursive: true });
        return null;
      },
    });
    expect(applied).toMatchObject({ ok: true, changed: true });
    expect(validations).toBe(2);
    expect(locks).toEqual([`${path}.lock`]);
  });

  test("a directory another writer cleans up while this one waits is created again", async () => {
    mkdirSync(INTEGRATION_CLIENTS.pi.detectDir({}, home), { recursive: true });
    const path = INTEGRATION_CLIENTS.pi.configPath({}, home);
    let attempts = 0;
    const seams = fastSeams({
      writeFile: async (target, payload, options) => {
        if (++attempts === 1) rmSync(dirname(path), { recursive: true });
        await defaultIntegrationWriterLockSeams.writeFile(target, payload, options);
      },
    });
    expect(await applyIntegrationCoordinated(input("pi"), { lockSeams: seams })).toMatchObject({ ok: true, changed: true });
    expect(attempts).toBe(2);
    expect(readdirSync(dirname(path)).filter(name => name.includes(".lock"))).toEqual([]);
  });

  test("a directory that never stays reports busy instead of writing without the lock", async () => {
    mkdirSync(INTEGRATION_CLIENTS.pi.detectDir({}, home), { recursive: true });
    const path = INTEGRATION_CLIENTS.pi.configPath({}, home);
    const seams = fastSeams({
      writeFile: async (target, payload, options) => {
        rmSync(dirname(path), { recursive: true, force: true });
        await defaultIntegrationWriterLockSeams.writeFile(target, payload, options);
      },
    });
    await expect(applyIntegrationCoordinated(input("pi"), { lockSeams: seams })).rejects.toBeInstanceOf(IntegrationWriterLockBusyError);
    expect(existsSync(path)).toBe(false);
    expect(store.readRecords().pi).toBeUndefined();
  });

  test.skipIf(process.platform === "win32" || process.geteuid?.() === 0)(
    "ZCode writes an established store although its own config directory cannot be created", async () => {
      const data = join(home, ".zcode");
      const storePath = join(root, "shared", "provider_config.json");
      mkdirSync(data);
      mkdirSync(dirname(storePath));
      writeFileSync(storePath, `${JSON.stringify({ schemaVersion: ZCODE_STORE_SCHEMA_VERSION, config: {} })}
`);
      chmodSync(data, 0o555);
      try {
        const env = { ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: storePath };
        expect(await applyIntegrationCoordinated(input("zcode", { env }))).toMatchObject({ ok: true, changed: true });
        expect(readFileSync(storePath, "utf8")).toContain("opencodex");
      } finally {
        chmodSync(data, 0o755);
      }
    });

  test.skipIf(process.platform === "win32" || process.geteuid?.() === 0)(
    "a read-only config directory keeps its answers: a no-op succeeds and a change is refused", async () => {
      const path = install("opencode");
      expect((await applyIntegrationCoordinated(input("opencode"))).ok).toBe(true);
      chmodSync(dirname(path), 0o555);
      try {
        expect(await applyIntegrationCoordinated(input("opencode"))).toMatchObject({ ok: true, changed: false });
        expect(await disableIntegrationCoordinated(input("opencode"))).toMatchObject({ ok: false, reason: "write_failed" });
      } finally {
        chmodSync(dirname(path), 0o755);
      }
    });

  test("a guarded directory that changes while the lock is contended gets no lock file", async () => {
    const path = install("opencode");
    let replaced = false;
    const created: string[] = [];
    const base = fileIO();
    const io = {
      ...base, appendJournal: store.appendJournal, putRecord: store.putRecord, dropRecord: store.dropRecord,
      statKind: (target: string) => {
        if (replaced) throw new Error("the account directory changed");
        return base.statKind(target);
      },
    };
    const seams = fastSeams({
      writeFile: async target => { created.push(target); throw Object.assign(new Error("held"), { code: "EEXIST" }); },
      delay: async () => { replaced = true; },
    });
    await expect(applyIntegrationCoordinated(input("opencode", { io }), { lockSeams: seams }))
      .rejects.toThrow("the account directory changed");
    expect(created).toEqual([`${path}.lock`]);
  });
});

describe("a writer that cannot await", () => {
  const attempt = () => tryHoldWriterLockSync(configPath, OWNER);

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a lock that cannot be read when it is released is recovered by this process", () => {
    const held = attempt();
    if (held.kind !== "held") throw new Error(held.kind);
    chmodSync(lockPath, 0o000);
    expect(releaseWriterLockSync(held.lock)).toBe(false);
    expect(attempt().kind).toBe("busy");
    chmodSync(lockPath, 0o600);
    const next = attempt();
    if (next.kind !== "held") throw new Error(next.kind);
    expect(attempt().kind).toBe("busy");
    expect(releaseWriterLockSync(next.lock)).toBe(true);
    expect(readdirSync(root)).toEqual([]);
  });

  test("a lock taken over from a dead holder is held against this process too", () => {
    plant(record());
    const taken = attempt();
    if (taken.kind !== "held") throw new Error(taken.kind);
    expect(writerLockInUse(lockPath)).toBe(true);
    expect(attempt().kind).toBe("busy");
    expect(writerLockHeld(taken.lock)).toBe(true);
    expect(releaseWriterLockSync(taken.lock)).toBe(true);
    expect(writerLockInUse(lockPath)).toBe(false);
  });

  test("holds the same lock file as a waiting writer, in both directions", async () => {
    const held = attempt();
    if (held.kind !== "held") throw new Error("setup");
    expect(held.lock.path).toBe(lockPath);
    expect(JSON.parse(readFileSync(lockPath, "utf8"))).toMatchObject({ version: 1, pid: process.pid, ownerScope: OWNER });
    expect(attempt()).toEqual({ kind: "busy" });
    await expectHeld();
    expect(releaseWriterLockSync(held.lock)).toBe(true);
    expect(readdirSync(root)).toEqual([]);
    await withIntegrationWriterLock(configPath, OWNER, async () => { expect(attempt()).toEqual({ kind: "busy" }); }, fastSeams());
  });

  test("recovers a lock whose holder is gone in its only attempt, and a claim beside it", () => {
    plant(record());
    plant(record(), 0, `${lockPath}.takeover`);
    const held = attempt();
    expect(held.kind).toBe("held");
    expect(readdirSync(root)).toEqual(["config.json.lock"]);
  });

  test("leaves a lock that proves nothing alone until it is old", () => {
    plant("");
    expect(attempt()).toEqual({ kind: "busy" });
    plant("", 11 * 60_000);
    expect(attempt().kind).toBe("held");
  });

  test("reports a directory and a link under the lock name as unsafe and keeps them", () => {
    mkdirSync(lockPath);
    expect(attempt()).toEqual({ kind: "unsafe" });
    rmSync(lockPath, { recursive: true });
    if (process.platform === "win32") return;
    symlinkSync(join(root, "nowhere"), lockPath);
    expect(attempt()).toEqual({ kind: "unsafe" });
    expect(lstatSync(lockPath).isSymbolicLink()).toBe(true);
  });

  test("does not release a lock another holder has by now", () => {
    const held = attempt();
    if (held.kind !== "held") throw new Error("setup");
    plant(record({ pid: process.pid }));
    expect(writerLockHeld(held.lock)).toBe(false);
    expect(releaseWriterLockSync(held.lock)).toBe(false);
    expect(existsSync(lockPath)).toBe(true);
  });

  test("remembers nothing for attempts that found somebody else inside", () => {
    plant(record({ pid: process.pid }));
    const remember = spyOn(Set.prototype, "add");
    try {
      for (let index = 0; index < 20; index++) expect(attempt()).toEqual({ kind: "busy" });
      expect(remember.mock.calls.filter(([value]) => typeof value === "string" && /^[0-9a-f-]{36}$/.test(value))).toEqual([]);
    } finally { remember.mockRestore(); }
  });
});
