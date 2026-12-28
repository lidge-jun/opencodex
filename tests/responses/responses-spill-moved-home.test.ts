/** The config directory is a link that moves: spill files stay with the store that names them. */
import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  clearResponseStateForTests, clearResponseStateMemoryForTests, configureResponseStatePersistence, expandPreviousResponseInput, flushPendingResponseSpillsForTests, flushResponseState,
  rememberResponseState, responseStatePersistPendingForTests, runPendingResponseStatePersistForTests, setResponseStateByteCapForTests,
  setSpilledResponseByteCapForTests, sweepExpiredResponseStates,
} from "../../src/responses/state";
import { responseSpillDirectory, setResponseSpillPayloadCapForTests, setSpillIoForTest } from "../../src/responses/spill-store";
import { setResponseStateDeltaCompactionThresholdsForTests } from "../../src/responses/state/delta-journal";
import * as formatGuard from "../../src/state/format-guard";
import { removeTreeWithRetry } from "../helpers/remove-tree";

describe("spill files behind a linked config directory", () => {
  let root = "";
  let home = "";
  let a = "";
  let b = "";
  let warn: Mock<typeof console.warn>;
  const priorHome = process.env.OPENCODEX_HOME;
  const remember = (id: string): void => rememberResponseState({ model: "test/model", input: id + "x".repeat(6_000), store: false },
    { id, output: [], status: "completed" }, undefined, { force: true });
  const replays = (id: string): boolean => JSON.stringify(expandPreviousResponseInput({ previous_response_id: id, input: "again" })).includes(id + "xxx");
  const spills = (dir: string): string[] => existsSync(responseSpillDirectory(dir)) ? readdirSync(responseSpillDirectory(dir)).sort() : [];
  const snapshot = (dir: string): string => join(dir, "responses-state.json");
  const flushError = async (): Promise<string> => flushResponseState().then(() => "", error => String(error));

  /** A junction needs no special right on Windows, so these tests run there as well. */
  function lead(to: string): void {
    try { if (process.platform === "win32") rmdirSync(home); else unlinkSync(home); } catch { /* the first link */ }
    symlinkSync(to, home, "junction");
  }
  function restart(): void {
    clearResponseStateMemoryForTests();
    setResponseStateByteCapForTests(4_000);
  }

  beforeEach(async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-spill-home-")));
    [home, a, b] = [join(root, "home"), join(root, "a"), join(root, "b")];
    for (const dir of [a, b]) mkdirSync(dir);
    process.env.OPENCODEX_HOME = home;
    warn = spyOn(console, "warn").mockImplementation(() => {});
    configureResponseStatePersistence("disk");
    lead(a);
    clearResponseStateForTests();
    // Too small for a response, but enough for what is left of each after it has spilled.
    setResponseStateByteCapForTests(4_000);
    remember("resp_a");
    remember("resp_other");
    await flushResponseState();
    expect(spills(a)).toHaveLength(2);
  });

  afterEach(() => {
    setResponseStateByteCapForTests(null);
    setSpilledResponseByteCapForTests(null);
    clearResponseStateForTests();
    configureResponseStatePersistence("disk");
    warn.mockRestore();
    removeTreeWithRetry(root);
    if (priorHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = priorHome;
  });

  test("a store that went its own way keeps files with the same names", async () => {
    cpSync(a, b, { recursive: true });
    writeFileSync(snapshot(b), readFileSync(snapshot(b), "utf8").replace("resp_other", "resp_newer"));
    const before = spills(b);
    lead(b);
    sweepExpiredResponseStates(Date.now() + 365 * 86_400_000);
    expect(spills(b)).toEqual(before);
  });

  test.skipIf(process.platform === "win32")("nothing is deleted while the link of the snapshot alone leads to another store beside the same files", async () => {
    writeFileSync(join(root, "other.json"), readFileSync(snapshot(a), "utf8").replace("resp_other", "resp_newer"));
    const before = spills(a);
    renameSync(snapshot(a), join(root, "first.json"));
    symlinkSync(join(root, "other.json"), snapshot(a));
    sweepExpiredResponseStates(Date.now() + 365 * 86_400_000);
    expect(await flushError()).toContain("link moved");
    expect(spills(a)).toEqual(before);
  });

  test("a renamed directory is not created again while the link leads to another store", async () => {
    const renamed = join(root, "renamed");
    writeFileSync(snapshot(b), readFileSync(snapshot(a), "utf8").replace("resp_other", "resp_newer"));
    renameSync(a, renamed);
    lead(b);
    remember("resp_meanwhile");
    expect(await flushError()).toContain("link moved");
    expect(existsSync(a)).toBe(false);
    expect(spills(b)).toEqual([]);
    lead(renamed);
    remember("resp_later");
    expect(await flushError()).toBe("");
    restart();
    expect(["resp_a", "resp_other", "resp_later"].filter(id => !replays(id))).toEqual([]);
  });

  test("what spills while the link leads elsewhere is there after the link came back", async () => {
    writeFileSync(snapshot(b), readFileSync(snapshot(a), "utf8").replace("resp_other", "resp_newer"));
    lead(b);
    remember("resp_meanwhile");
    expect(await flushError()).toContain("link moved");
    expect(spills(b)).toEqual([]);
    expect(replays("resp_meanwhile")).toBe(true);
    lead(a);
    expect(await flushError()).toBe("");
    restart();
    expect(["resp_a", "resp_other", "resp_meanwhile"].filter(id => !replays(id))).toEqual([]);
  });

  test("a save does not go where its spill files are missing", async () => {
    lead(b);
    remember("resp_meanwhile");
    expect(await flushError()).toContain("link moved");
    expect(readdirSync(b)).toEqual([]);
    lead(a);
    expect(await flushError()).toBe("");
    restart();
    expect(replays("resp_meanwhile")).toBe(true);
  });

  const rememberSmall = (id: string): void => rememberResponseState({ model: "test/model", input: id + "xxx", store: false },
    { id, output: [], status: "completed" }, undefined, { force: true });
  /** Windows makes no symbolic link to a file without a special right, and root reads every directory. */
  const posixUser = process.platform !== "win32" && process.getuid?.() !== 0;

  for (const [name, runs, prepare] of [
    ["a directory that does not exist", true, () => rmSync(b, { recursive: true })],
    ["a snapshot link without a target", process.platform !== "win32", () => symlinkSync(join(root, "nothing.json"), snapshot(b))],
    ["a directory that cannot be read", posixUser, () => chmodSync(b, 0)],
  ] as const) {
    test.skipIf(!runs)("a save stays pending while the link leads to " + name, async () => {
      // Without spill files, whose absence at the new place would stop the save as well.
      setResponseStateByteCapForTests(null);
      clearResponseStateForTests();
      rememberSmall("resp_first");
      await flushResponseState();
      prepare();
      lead(b);
      rememberSmall("resp_small");
      try {
        await runPendingResponseStatePersistForTests();
        expect(responseStatePersistPendingForTests()).toBe(true);
        expect(await flushError()).toContain("link moved");
        expect(warn.mock.calls.filter(([message]) => String(message).includes("[responses-state]"))).toHaveLength(1);
      } finally { if (existsSync(b)) chmodSync(b, 0o700); }
      lead(a);
      expect(await flushError()).toBe("");
      clearResponseStateMemoryForTests();
      expect(["resp_first", "resp_small"].filter(id => !replays(id))).toEqual([]);
    });
  }

  test("the size limit still holds while a save waits, and spares the files of the last save", async () => {
    const saved = spills(a);
    writeFileSync(snapshot(b), readFileSync(snapshot(a), "utf8").replace("resp_other", "resp_newer"));
    setResponseStateByteCapForTests(20_000);
    setSpilledResponseByteCapForTests(30_000);
    lead(b);
    for (let index = 0; index < 30; index += 1) remember("resp_more_" + index);
    expect(spills(a)).toEqual(expect.arrayContaining(saved));
    const bytes = spills(a).reduce((sum, file) => sum + statSync(join(responseSpillDirectory(a), file)).size, 0);
    expect(bytes).toBeLessThanOrEqual(30_000 + 2 * 6_200);
    expect(replays("resp_more_29")).toBe(true);
    lead(a);
    expect(await flushError()).toBe("");
  });

  test.skipIf(process.platform === "win32")("the size limit holds as well while the link of the snapshot leads nowhere", async () => {
    const saved = spills(a);
    renameSync(snapshot(a), join(root, "first.json"));
    symlinkSync(join(root, "nowhere", "first.json"), snapshot(a));
    setSpilledResponseByteCapForTests(30_000);
    for (let round = 0; round < 6; round += 1) {
      for (let index = 0; index < 3; index += 1) remember("resp_more_" + round + index);
      await runPendingResponseStatePersistForTests();
      // An entry that goes takes its file along, unless the failed save counted the file as saved.
      sweepExpiredResponseStates(Date.now() + 365 * 86_400_000);
    }
    const bytes = spills(a).reduce((sum, file) => sum + statSync(join(responseSpillDirectory(a), file)).size, 0);
    expect(bytes).toBeLessThanOrEqual(30_000 + 2 * 6_200);
    expect(spills(a)).toEqual(expect.arrayContaining(saved));
    unlinkSync(snapshot(a));
    symlinkSync(join(root, "first.json"), snapshot(a));
    expect(await flushError()).toBe("");
  });

  test("a renamed directory is not created again before the link follows it", async () => {
    const renamed = join(root, "renamed");
    renameSync(a, renamed);
    remember("resp_lost");
    await runPendingResponseStatePersistForTests();
    expect(existsSync(a)).toBe(false);
    lead(renamed);
    remember("resp_later");
    expect(await flushError()).toBe("");
    restart();
    expect(["resp_a", "resp_other", "resp_later"].filter(id => !replays(id))).toEqual([]);
  });

  for (const [name, meanwhile] of [["to nothing", () => a], ["to another directory", () => b]] as const) {
    test("a continuation survives being asked for while its directory is renamed and the link leads " + name, async () => {
      const renamed = join(root, "renamed");
      renameSync(a, renamed);
      lead(meanwhile());
      expect(replays("resp_a")).toBe(false);
      lead(renamed);
      rememberSmall("resp_small");
      expect(await flushError()).toBe("");
      restart();
      expect(["resp_a", "resp_other", "resp_small"].filter(id => !replays(id))).toEqual([]);
    });
  }

  /** A save to a copy of the store reaches its file, but the link has moved back when that is checked. */
  async function interruptHandoff(prepare = () => cpSync(a, b, { recursive: true }), id = "resp_small"): Promise<void> {
    prepare();
    lead(b);
    rememberSmall(id);
    const note = formatGuard.noteWrittenStoreFile;
    const spy = spyOn(formatGuard, "noteWrittenStoreFile").mockImplementationOnce((...args) => { lead(a); note(...args); });
    try {
      await runPendingResponseStatePersistForTests();
      expect(spy).toHaveBeenCalledTimes(1);
    } finally { spy.mockRestore(); }
    expect(readFileSync(snapshot(b), "utf8")).toContain(id);
    expect(readFileSync(snapshot(a), "utf8")).not.toContain(id);
    expect(responseStatePersistPendingForTests()).toBe(true);
  }

  test("the size limit spares the files of the first store when the link moved back and forth during a save", async () => {
    const saved = spills(a);
    await interruptHandoff();
    lead(b);
    setSpilledResponseByteCapForTests(1);
    sweepExpiredResponseStates();
    expect(spills(a)).toEqual(saved);
    expect(spills(b)).toEqual(saved);
    setSpilledResponseByteCapForTests(null);
    expect(await flushError()).toBe("");
    restart();
    expect(["resp_a", "resp_other", "resp_small"].filter(id => !replays(id))).toEqual([]);
  });

  test("the size limit applies to the second store once a repeated save has moved there", async () => {
    const saved = spills(a);
    await interruptHandoff();
    lead(b);
    expect(await flushError()).toBe("");
    setSpilledResponseByteCapForTests(1);
    sweepExpiredResponseStates();
    expect(spills(b)).toEqual([]);
    expect(spills(a)).toEqual(saved);
  });

  test("the first store goes on when the link stays there after an interrupted move", async () => {
    await interruptHandoff();
    remember("resp_later");
    expect(await flushError()).toBe("");
    expect(spills(a).some(file => file.startsWith("resp_later."))).toBe(true);
    expect(spills(b).some(file => file.startsWith("resp_later."))).toBe(false);
    restart();
    expect(["resp_a", "resp_other", "resp_small", "resp_later"].filter(id => !replays(id))).toEqual([]);
  });

  for (const [name, directory] of [["is a link", () => home], ["lies below one, as in the temporary directory of macOS", () => join(home, "nested")]] as const) {
    test("a spill file has one path from its first byte to its deletion when the config directory " + name, async () => {
      // Permission checks and failed deletions are remembered by path.
      clearResponseStateForTests();
      mkdirSync(directory(), { recursive: true });
      process.env.OPENCODEX_HOME = directory();
      const published: string[] = [];
      const deleted: string[] = [];
      setSpillIoForTest({
        link: (from, to) => { published.push(to); linkSync(from, to); },
        unlink: path => { deleted.push(path); unlinkSync(path); },
      });
      try {
        remember("resp_new");
        await flushPendingResponseSpillsForTests();
        await flushResponseState();
        expect(replays("resp_new")).toBe(true);
        sweepExpiredResponseStates(Date.now() + 365 * 86_400_000);
      } finally { setSpillIoForTest(null); }
      expect(published).toHaveLength(1);
      expect(deleted.filter(path => path.endsWith(".spill.json"))).toEqual(published);
      expect(dirname(published[0]!)).toBe(responseSpillDirectory());
      expect(responseSpillDirectory(directory())).toBe(responseSpillDirectory());
      expect(realpathSync.native(responseSpillDirectory())).toBe(responseSpillDirectory());
    });
  }

  test("a save goes to an empty directory that lacks only a spill file no entry names any more", async () => {
    const superseded = spills(a).find(file => file.startsWith("resp_a."))!;
    remember("resp_a");
    await flushPendingResponseSpillsForTests();
    const before = spills(a);
    expect(before).toHaveLength(3);
    cpSync(responseSpillDirectory(a), responseSpillDirectory(b), { recursive: true });
    unlinkSync(join(responseSpillDirectory(b), superseded));
    lead(b);
    expect(await flushError()).toBe("");
    expect(spills(a)).toEqual(before);
    restart();
    expect(["resp_a", "resp_other"].filter(id => !replays(id))).toEqual([]);
  });

  test("a copy that got two interrupted saves is still known, although the journal of the first store grew between them", async () => {
    setResponseStateDeltaCompactionThresholdsForTests({ enableFromBytes: 1 });
    try {
      const journal = (dir: string): string => readFileSync(snapshot(dir) + ".delta.jsonl", "utf8");
      rememberSmall("resp_first");
      await runPendingResponseStatePersistForTests();
      await interruptHandoff();
      rememberSmall("resp_between");
      await runPendingResponseStatePersistForTests();
      expect(journal(a)).toContain("resp_between");
      expect(journal(b)).not.toContain("resp_between");
      await interruptHandoff(() => {}, "resp_last");
      lead(b);
      expect(await flushError()).toBe("");
    } finally { setResponseStateDeltaCompactionThresholdsForTests(null); }
    restart();
    expect(["resp_a", "resp_other", "resp_first", "resp_small", "resp_between", "resp_last"].filter(id => !replays(id))).toEqual([]);
  });

  test("a save is complete after a journal was cut short while the link led elsewhere", async () => {
    setResponseStateDeltaCompactionThresholdsForTests({ enableFromBytes: 1 });
    const write = fs.writeFileSync;
    try {
      rememberSmall("resp_first");
      await runPendingResponseStatePersistForTests();
      rememberSmall("resp_small");
      const spy = spyOn(fs, "writeFileSync").mockImplementation((target, data, options) => {
        if (typeof target !== "number") return write(target, data, options);
        write(target, (data as Buffer).subarray(0, 20));
        lead(b);
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      });
      try { await runPendingResponseStatePersistForTests(); } finally { spy.mockRestore(); }
      expect(readFileSync(snapshot(a) + ".delta.jsonl", "utf8").endsWith("\n")).toBe(false);
      lead(a);
      await runPendingResponseStatePersistForTests();
      expect(responseStatePersistPendingForTests()).toBe(false);
    } finally { setResponseStateDeltaCompactionThresholdsForTests(null); }
    restart();
    expect(["resp_a", "resp_other", "resp_first", "resp_small"].filter(id => !replays(id))).toEqual([]);
  });

  test("an interrupted save to a directory without a snapshot does not count as one to the first store", async () => {
    const c = join(root, "c");
    await interruptHandoff(() => cpSync(responseSpillDirectory(a), responseSpillDirectory(b), { recursive: true }));
    cpSync(a, c, { recursive: true });
    lead(c);
    expect(await flushError()).toBe("");
    expect(readFileSync(snapshot(c), "utf8")).toContain("resp_small");
    restart();
    expect(["resp_a", "resp_other", "resp_small"].filter(id => !replays(id))).toEqual([]);
  });

  test("a save does not name a spill file that went missing, although its entry was replaced meanwhile", async () => {
    cpSync(a, b, { recursive: true });
    const before = readFileSync(snapshot(b), "utf8");
    const replaced = spills(b).find(file => file.startsWith("resp_a."))!;
    lead(b);
    rememberSmall("resp_small");
    const check = formatGuard.assertJsonStoreFileSupported;
    const spy = spyOn(formatGuard, "assertJsonStoreFileSupported").mockImplementation((id, path, limit) => {
      check(id, path, limit);
      const file = join(responseSpillDirectory(b), replaced);
      if (path !== snapshot(b) || !existsSync(file) || !readdirSync(b).some(name => name.includes(".ocx."))) return;
      unlinkSync(file);
      // Too large to keep, so the entry goes without a new file.
      setResponseSpillPayloadCapForTests(1);
      remember("resp_a");
      setResponseSpillPayloadCapForTests(null);
    });
    try { await runPendingResponseStatePersistForTests(); } finally {
      setResponseSpillPayloadCapForTests(null);
      spy.mockRestore();
    }
    expect(spills(b)).not.toContain(replaced);
    expect(readFileSync(snapshot(b), "utf8")).toBe(before);
    expect(await flushError()).toBe("");
    expect(readFileSync(snapshot(b), "utf8")).not.toContain(replaced);
    restart();
    expect(["resp_other", "resp_small"].filter(id => !replays(id))).toEqual([]);
  });

  test("a spill file counts as saved from the moment its snapshot is in place", async () => {
    writeFileSync(snapshot(b), readFileSync(snapshot(a), "utf8").replace("resp_other", "resp_newer"));
    remember("resp_new");
    await flushPendingResponseSpillsForTests();
    const before = spills(a);
    const rename = fs.renameSync;
    const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      rename(from, to);
      if (to !== snapshot(a)) return;
      // Runs before the save goes on.
      queueMicrotask(() => {
        lead(b);
        setSpilledResponseByteCapForTests(1);
        sweepExpiredResponseStates();
      });
    });
    try { await runPendingResponseStatePersistForTests(); } finally { spy.mockRestore(); }
    expect(realpathSync.native(home)).toBe(b);
    expect(readFileSync(snapshot(a), "utf8")).toContain("resp_new");
    expect(spills(a)).toEqual(before);
    setSpilledResponseByteCapForTests(null);
    lead(a);
    restart();
    expect(["resp_a", "resp_other", "resp_new"].filter(id => !replays(id))).toEqual([]);
  });

  describe("a spill file that a failed save did not publish", () => {
    /** The link leads to another store, and nothing fits the size limit. */
    function evictElsewhere(): void {
      setSpilledResponseByteCapForTests(1);
      sweepExpiredResponseStates();
    }
    beforeEach(() => writeFileSync(snapshot(b), readFileSync(snapshot(a), "utf8").replace("resp_other", "resp_newer")));

    test("can still be evicted after the rename of the snapshot failed", async () => {
      const saved = spills(a);
      remember("resp_meanwhile");
      await flushPendingResponseSpillsForTests();
      expect(spills(a)).toHaveLength(3);
      const kept = join(root, "kept.json");
      const check = formatGuard.assertJsonStoreFileSupported;
      const spy = spyOn(formatGuard, "assertJsonStoreFileSupported").mockImplementation((id, path, limit) => {
        check(id, path, limit);
        // The last check before the rename. A file cannot replace a directory.
        if (path !== snapshot(a) || existsSync(kept) || !readdirSync(a).some(file => file.includes(".ocx."))) return;
        renameSync(path, kept);
        mkdirSync(path);
      });
      try { await runPendingResponseStatePersistForTests(); } finally { spy.mockRestore(); }
      rmdirSync(snapshot(a));
      renameSync(kept, snapshot(a));
      expect(readFileSync(snapshot(a), "utf8")).not.toContain("resp_meanwhile");
      lead(b);
      evictElsewhere();
      expect(spills(a)).toEqual(saved);
    });

    test("can still be evicted while Windows waits to repeat the rename", async () => {
      const saved = spills(a);
      remember("resp_meanwhile");
      await flushPendingResponseSpillsForTests();
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      const rename = fs.renameSync;
      const renameSpy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (to !== snapshot(a)) return rename(from, to);
        // Only the code that decides about a repetition sees this platform.
        Object.defineProperty(process, "platform", { ...platform, value: "win32" });
        throw Object.assign(new Error("in use"), { code: "EPERM" });
      });
      let waited = false;
      const sleep = spyOn(Bun, "sleep").mockImplementation(async () => {
        Object.defineProperty(process, "platform", platform);
        waited = true;
        lead(b);
        evictElsewhere();
        expect(spills(a)).toEqual(saved);
      });
      try { await runPendingResponseStatePersistForTests(); } finally {
        Object.defineProperty(process, "platform", platform);
        sleep.mockRestore();
        renameSpy.mockRestore();
      }
      expect(waited).toBe(true);
      expect(spills(a)).toEqual(saved);
    });

    test("can still be evicted when it was written after the snapshot was put together", async () => {
      const saved = spills(a);
      rememberSmall("resp_small");
      const check = formatGuard.assertJsonStoreFileSupported;
      let during = false;
      const spy = spyOn(formatGuard, "assertJsonStoreFileSupported").mockImplementation((id, path, limit) => {
        check(id, path, limit);
        if (during || path !== snapshot(a) || !readdirSync(a).some(file => file.includes(".ocx."))) return;
        during = true;
        remember("resp_during");
      });
      try { await runPendingResponseStatePersistForTests(); } finally { spy.mockRestore(); }
      await flushPendingResponseSpillsForTests();
      expect(readFileSync(snapshot(a), "utf8")).toContain("resp_small");
      expect(readFileSync(snapshot(a), "utf8")).not.toContain("resp_during");
      expect(spills(a)).toHaveLength(3);
      lead(b);
      evictElsewhere();
      expect(spills(a)).toEqual(saved);
    });

    for (const [name, written, left] of [["before its first byte", 0, 2], ["after some records", 1, 3]] as const) {
      test("is " + (written ? "kept" : "evicted") + " when writing a journal failed " + name, async () => {
        remember("resp_meanwhile");
        await flushPendingResponseSpillsForTests();
        const write = fs.writeFileSync;
        const spy = spyOn(fs, "writeFileSync").mockImplementation((target, data, options) => {
          if (typeof target !== "number" || !existsSync(snapshot(a) + ".delta.jsonl")) return write(target, data, options);
          if (written) write(target, data);
          // The snapshot is the next thing to try, and it is not saved either.
          lead(b);
          throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
        });
        setResponseStateDeltaCompactionThresholdsForTests({ enableFromBytes: 1 });
        try { await runPendingResponseStatePersistForTests(); } finally {
          setResponseStateDeltaCompactionThresholdsForTests(null);
          spy.mockRestore();
        }
        expect(realpathSync.native(home)).toBe(b);
        expect(statSync(snapshot(a) + ".delta.jsonl").size > 0).toBe(written > 0);
        evictElsewhere();
        expect(spills(a)).toHaveLength(left);
      });
    }

    test("can still be evicted after the link moved before the first record of a journal", async () => {
      const saved = spills(a);
      remember("resp_meanwhile");
      await flushPendingResponseSpillsForTests();
      const check = formatGuard.assertJsonStoreFileSupported;
      const spy = spyOn(formatGuard, "assertJsonStoreFileSupported").mockImplementation((id, path, limit) => {
        check(id, path, limit);
        if (path === snapshot(a) && existsSync(snapshot(a) + ".delta.jsonl")) lead(b);
      });
      setResponseStateDeltaCompactionThresholdsForTests({ enableFromBytes: 1 });
      try { await runPendingResponseStatePersistForTests(); } finally {
        setResponseStateDeltaCompactionThresholdsForTests(null);
        spy.mockRestore();
      }
      expect(realpathSync.native(home)).toBe(b);
      expect(readFileSync(snapshot(a) + ".delta.jsonl", "utf8")).toBe("");
      evictElsewhere();
      expect(spills(a)).toEqual(saved);
    });
  });

  test("one warning says that a save waits, whatever it waits for", async () => {
    lead(b);
    rememberSmall("resp_small");
    for (let attempt = 0; attempt < 3; attempt += 1) await flushError();
    expect(warn.mock.calls.filter(([message]) => String(message).includes("[responses-state]"))).toHaveLength(1);
  });

  test.skipIf(process.platform === "win32")("a journal beside a linked snapshot counts as data of the other store", async () => {
    setResponseStateByteCapForTests(null);
    clearResponseStateForTests();
    writeFileSync(join(root, "empty.json"), "");
    symlinkSync(join(root, "empty.json"), snapshot(b));
    const journal = snapshot(b) + ".delta.jsonl";
    writeFileSync(journal, JSON.stringify({ v: 1, op: "del", id: "resp_x" }) + "\n");
    rememberSmall("resp_small");
    await flushResponseState();
    lead(b);
    rememberSmall("resp_next");
    expect(await flushError()).toContain("link moved");
    expect(existsSync(journal)).toBe(true);
    unlinkSync(journal);
    expect(await flushError()).toBe("");
    expect(readFileSync(join(root, "empty.json"), "utf8")).toContain("resp_next");
  });

  for (const [name, move] of [
    ["a complete copy", () => cpSync(a, b, { recursive: true })],
    ["its renamed directory", () => { rmSync(b, { recursive: true }); renameSync(a, b); }],
  ] as const) {
    test("a save goes on in " + name + ", and so do later spills", async () => {
      move();
      lead(b);
      sweepExpiredResponseStates();
      expect(replays("resp_a")).toBe(true);
      setResponseStateByteCapForTests(null);
      rememberResponseState({ model: "test/model", input: "small", store: false }, { id: "resp_small", output: [], status: "completed" }, undefined, { force: true });
      expect(await flushError()).toBe("");
      setResponseStateByteCapForTests(4_000);
      remember("resp_later");
      expect(await flushError()).toBe("");
      expect(spills(b).some(file => file.startsWith("resp_later."))).toBe(true);
      expect(spills(a).some(file => file.startsWith("resp_later."))).toBe(false);
      restart();
      expect(["resp_a", "resp_other", "resp_later"].filter(id => !replays(id))).toEqual([]);
    });
  }
});
