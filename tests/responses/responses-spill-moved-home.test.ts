/** The config directory is a link that moves: spill files stay with the store that names them. */
import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearResponseStateForTests, clearResponseStateMemoryForTests, configureResponseStatePersistence, expandPreviousResponseInput, flushResponseState,
  rememberResponseState, responseStatePersistPendingForTests, runPendingResponseStatePersistForTests, setResponseStateByteCapForTests,
  setSpilledResponseByteCapForTests, sweepExpiredResponseStates,
} from "../../src/responses/state";
import { responseSpillDirectory } from "../../src/responses/spill-store";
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
