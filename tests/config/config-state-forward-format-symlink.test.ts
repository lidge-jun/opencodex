/** A store behind a symbolic link: the file and the journals a save really touches are the ones that get checked. */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test, type Mock } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearResponseStateForTests, configureResponseStatePersistence, flushResponseState, rememberResponseState, responseStatePersistMetricsForTests,
  responseStatePersistPendingForTests, runPendingResponseStatePersistForTests,
} from "../../src/responses/state";
import { assertDeltaJournalSupported, DELTA_JOURNAL_VERSION } from "../../src/responses/state/delta-journal";
import { ResponseStatePersistWriter } from "../../src/responses/state/persist-writer";
import { responseStateFormatRefusal } from "../../src/responses/state/persistence-mode";
import {
  flushThoughtSignatureReplayForTests, lookupReplayThoughtSignature, rememberThoughtSignatureForReplay, resetThoughtSignatureReplayForTests,
  thoughtSignatureReplayRefusalForTests,
} from "../../src/responses/thought-signature-replay";
import * as formatGuard from "../../src/state/format-guard";
import { stateStoreFormat } from "../../src/state/format-guard";
import { removeTreeWithRetry } from "../helpers/remove-tree";

const canSymlink = (() => {
  const probe = mkdtempSync(join(tmpdir(), "ocx-symlink-probe-"));
  try {
    writeFileSync(join(probe, "file"), "");
    symlinkSync(join(probe, "file"), join(probe, "link"), "file");
    return true;
  } catch { return false; }
  finally { removeTreeWithRetry(probe); }
})();

/** Removing a file needs a directory that allows it. Windows and root ignore the mode. */
const canLockDirectory = process.platform !== "win32" && process.getuid?.() !== 0;
const JOURNAL = ".delta.jsonl";
const text = (path: string): string => readFileSync(path, "utf8");
const journalOf = (version: number, id: string): string => JSON.stringify({ v: version, op: "del", id }) + "\n";
const NEWER_JOURNAL = journalOf(DELTA_JOURNAL_VERSION + 1, "newer");
const CURRENT_JOURNAL = journalOf(DELTA_JOURNAL_VERSION, "current");

describe.skipIf(!canSymlink)("a store behind a symbolic link", () => {
  let home = "";
  let link = "";
  let a = "";
  let b = "";
  let warn: Mock<typeof console.warn>;
  const priorHome = process.env.OPENCODEX_HOME;

  beforeEach(() => {
    home = realpathSync.native(mkdtempSync(join(tmpdir(), "ocx-forward-format-link-")));
    process.env.OPENCODEX_HOME = home;
    for (const dir of ["a", "b"]) mkdirSync(join(home, dir));
    warn = spyOn(console, "warn").mockImplementation(() => {});
    configureResponseStatePersistence("disk");
    clearResponseStateForTests();
    resetThoughtSignatureReplayForTests();
  });

  afterEach(async () => {
    await flushThoughtSignatureReplayForTests();
    resetThoughtSignatureReplayForTests();
    clearResponseStateForTests();
    configureResponseStatePersistence("disk");
    warn.mockRestore();
    removeTreeWithRetry(home);
    if (priorHome === undefined) delete process.env.OPENCODEX_HOME;
    else process.env.OPENCODEX_HOME = priorHome;
  });

  /** Two current files, and the store's own path as a link to the first. */
  function linkStore(name: string, current: string): void {
    [link, a, b] = [join(home, name), join(home, "a", name), join(home, "b", name)];
    for (const path of [a, b]) writeFileSync(path, current, { mode: 0o600 });
    symlinkSync(a, link, "file");
  }

  function repoint(to = b): void {
    unlinkSync(link);
    symlinkSync(to, link, "file");
  }

  /** Wait until a save has begun to write its temporary file beside the first target. */
  async function untilTempFile(dir = join(home, "a")): Promise<void> {
    const writing = () => readdirSync(dir).some(file => file.includes(".ocx."));
    for (let turn = 0; !writing() && turn < 1_000; turn += 1) await Promise.resolve();
    expect(writing()).toBe(true);
  }

  /** How many of the files the next check before a save would have to read. */
  function expectReadAgain(paths: string[], times: number): void {
    const read = mock(() => {});
    for (const path of paths) formatGuard.checkOncePerFileState(path, read);
    expect(read).toHaveBeenCalledTimes(times);
  }

  const temps = (): string[] => ["", "a", "b"].flatMap(dir => readdirSync(join(home, dir)).filter(file => file.endsWith(".tmp")));

  describe("responses-state", () => {
    const { format } = stateStoreFormat("responses-state");
    const CURRENT = JSON.stringify({ version: format, states: [] });
    const NEWER = JSON.stringify({ version: format + 1, states: [], fromNewerBuild: true });
    let writer: ResponseStatePersistWriter;
    const states = new Map([["resp_pending", { kind: "spill-failed" as const, createdAt: Date.now(), sizeBytes: 50 }]]);
    const save = () => writer.write({ path: link, attemptLimit: 1, forceCompact: true, states, snapshotTotalBytes: 1e6, snapshotFileMaxBytes: 1e6,
      residentEntryMaxBytes: 1e6, nowMs: Date.now, readRevision: () => 0, onStable: () => {} });

    beforeEach(() => {
      linkStore("responses-state.json", CURRENT);
      writer = new ResponseStatePersistWriter();
      writer.notePut("resp_pending");
    });

    test("a save does not replace the file it started with once that is newer, although the link moved on", async () => {
      const saving = save();
      await untilTempFile();
      repoint();
      writeFileSync(a, NEWER);
      writeFileSync(a + JOURNAL, NEWER_JOURNAL);
      expect(await saving).toBe("failed");
      expect(responseStateFormatRefusal()?.storeId).toBe("responses-state");
      expect([text(a), text(a + JOURNAL), text(b)]).toEqual([NEWER, NEWER_JOURNAL, CURRENT]);
      expect(writer.metricsForTests().dirtyCount).toBe(1);
      expect(temps()).toEqual([]);
    });

    test("a newer journal beside the file a save started with is enough", async () => {
      const saving = save();
      await untilTempFile();
      repoint();
      writeFileSync(a + JOURNAL, NEWER_JOURNAL);
      expect(await saving).toBe("failed");
      expect(responseStateFormatRefusal()?.storeId).toBe("responses-state-delta");
      expect([text(a), text(a + JOURNAL), text(b)]).toEqual([CURRENT, NEWER_JOURNAL, CURRENT]);
    });

    test("a link that moves between current files keeps the journal at its new target, and the next save goes there", async () => {
      const saving = save();
      await untilTempFile();
      repoint();
      writeFileSync(b + JOURNAL, CURRENT_JOURNAL);
      expect(await saving).toBe("moved");
      expect(responseStateFormatRefusal()).toBeUndefined();
      expect([text(a), text(b), text(b + JOURNAL)]).toEqual([CURRENT, CURRENT, CURRENT_JOURNAL]);
      expect(writer.metricsForTests().dirtyCount).toBe(1);
      expect(temps()).toEqual([]);
      expect(await save()).toBe("stable");
      expect(text(b)).toContain("resp_pending");
      expect(text(a)).toBe(CURRENT);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
    });

    test("a save creates the target of the link again when it was deleted meanwhile", async () => {
      const saving = save();
      await untilTempFile();
      unlinkSync(a);
      expect(await saving).toBe("stable");
      expect(text(a)).toContain("resp_pending");
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
    });

    test("a link that moves to a missing file is noticed as well", async () => {
      const saving = save();
      await untilTempFile();
      repoint(join(home, "b", "missing.json"));
      expect(await saving).toBe("moved");
      expect(text(a)).toBe(CURRENT);
    });

    test("a link that moves to a place that cannot be inspected is noticed as well", async () => {
      const saving = save();
      await untilTempFile();
      repoint(link);
      expect(await saving).toBe("moved");
      expect(text(a)).toBe(CURRENT);
    });

    test.skipIf(!canLockDirectory)("a link that moves is noticed even if the temporary file cannot be removed", async () => {
      const saving = save();
      await untilTempFile();
      repoint();
      chmodSync(join(home, "a"), 0o500);
      try { expect(await saving).toBe("moved"); } finally { chmodSync(join(home, "a"), 0o700); }
      expect([text(a), text(b)]).toEqual([CURRENT, CURRENT]);
    });

    test("a relative link in a linked directory leads where the system follows it", async () => {
      // cfg is dot/c, so "../a" beside the store means dot/a. In the text of the path it is home/a.
      const name = "responses-state.json";
      const target = join(home, "dot", "a", name);
      for (const dir of ["a", "c"]) mkdirSync(join(home, "dot", dir), { recursive: true });
      writeFileSync(target, CURRENT, { mode: 0o600 });
      symlinkSync(join("..", "a", name), join(home, "dot", "c", name), "file");
      symlinkSync(join(home, "dot", "c"), join(home, "cfg"), "dir");
      link = join(home, "cfg", name);
      const saving = save();
      await untilTempFile(join(home, "dot", "a"));
      unlinkSync(target);
      expect(await saving).toBe("stable");
      expect(text(target)).toContain("resp_pending");
    });

    test("a link that moves because its target's directory was renamed is noticed as well", async () => {
      const saving = save();
      await untilTempFile();
      renameSync(join(home, "a"), join(home, "renamed"));
      const target = join(home, "renamed", "responses-state.json");
      repoint(target);
      expect(await saving).toBe("moved");
      expect(text(target)).toBe(CURRENT);
      expect(await save()).toBe("stable");
      expect(text(target)).toContain("resp_pending");
    });

    test("a linked directory that moves during the first save is noticed as well", async () => {
      const directory = join(home, "cfg");
      symlinkSync(join(home, "a"), directory, "dir");
      for (const path of [a, b]) unlinkSync(path);
      link = join(directory, "responses-state.json");
      const saving = save();
      await untilTempFile();
      unlinkSync(directory);
      symlinkSync(join(home, "b"), directory, "dir");
      expect(await saving).toBe("moved");
      expect(await save()).toBe("stable");
      expect(text(b)).toContain("resp_pending");
      expect(existsSync(a)).toBe(false);
    });

    test("a store file that becomes a link during a save is not replaced", async () => {
      link = a;
      const saving = save();
      await untilTempFile();
      repoint();
      expect(await saving).toBe("moved");
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(await save()).toBe("stable");
      expect(text(b)).toContain("resp_pending");
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
    });

    test("a deleted directory is no moved link, whichever way it is reached", async () => {
      symlinkSync(home, join(home, "via"), "dir");
      repoint(join(home, "via", "a", "responses-state.json"));
      const saving = save();
      await untilTempFile();
      removeTreeWithRetry(join(home, "a"));
      expect(await saving).toBe("failed");
      expect(writer.unsavedSinceMove).toBe(false);
    });

    test("a journal is checked once when the directory of the store is a link", () => {
      symlinkSync(join(home, "a"), join(home, "cfg"), "dir");
      const checked = spyOn(formatGuard, "checkOncePerFileState").mockImplementation(() => {});
      try {
        assertDeltaJournalSupported(join(home, "cfg", "responses-state.json"));
        expect(checked).toHaveBeenCalledTimes(1);
        assertDeltaJournalSupported(link);
        expect(checked).toHaveBeenCalledTimes(3);
      } finally { checked.mockRestore(); }
    });

    /** Move the link during the next `times` saves, right when each one checks the path before its rename. */
    async function whileLinkMoves(times: number, run: () => Promise<void>, to = b): Promise<number> {
      const check = formatGuard.assertJsonStoreFileSupported;
      let moves = 0;
      const spy = spyOn(formatGuard, "assertJsonStoreFileSupported").mockImplementation((id, path, limit) => {
        if (path === link && moves < times && temps().length > 0) repoint(++moves % 2 === 1 ? to : a);
        check(id, path, limit);
      });
      try { await run(); } finally { spy.mockRestore(); }
      return moves;
    }
    const remember = (id: string): void => rememberResponseState({ model: "test/model", input: "hello", store: false },
      { id, output: [], status: "completed" }, undefined, { force: true });

    test("a shutdown repeats a save whose link moved", async () => {
      remember("resp_new");
      expect(await whileLinkMoves(1, flushResponseState)).toBe(1);
      expect(text(b)).toContain("resp_new");
      expect(text(a)).toBe(CURRENT);
    });

    test("a shutdown that could save nowhere reports it", async () => {
      remember("resp_new");
      let error: unknown;
      const moves = await whileLinkMoves(100, () => flushResponseState().catch(cause => { error = cause; }));
      expect(moves).toBe(2);
      expect(String(error)).toContain("link moved");
      expect([text(a), text(b)]).toEqual([CURRENT, CURRENT]);
      expect(responseStatePersistMetricsForTests().dirtyCount).toBe(1);
      // The save stays pending, so the next flush does not pass it over.
      await flushResponseState();
      expect(text(link)).toContain("resp_new");
      expect(responseStatePersistMetricsForTests().dirtyCount).toBe(0);
    });

    for (const [name, first] of [["shutdown", () => flushResponseState().catch(() => {})], ["background save", runPendingResponseStatePersistForTests]] as const) {
      test("a " + name + " whose link moved to a missing file stays pending until the file is there", async () => {
        const missing = join(home, "b", "missing.json");
        remember("resp_new");
        expect(await whileLinkMoves(1, first, missing)).toBe(1);
        await runPendingResponseStatePersistForTests();
        for (let attempt = 0; attempt < 2; attempt += 1) {
          let error: unknown;
          await flushResponseState().catch(cause => { error = cause; });
          expect(String(error)).toContain("link moved");
          expect(responseStatePersistMetricsForTests().dirtyCount).toBe(1);
          expect(responseStatePersistPendingForTests()).toBe(true);
        }
        writeFileSync(missing, CURRENT);
        await flushResponseState();
        expect(text(missing)).toContain("resp_new");
        expect(text(a)).toBe(CURRENT);
        expect(responseStatePersistPendingForTests()).toBe(false);
        await flushResponseState();
      });
    }

    test("a shutdown whose link moved to a newer file keeps everything in memory", async () => {
      writeFileSync(b, NEWER);
      remember("resp_new");
      expect(await whileLinkMoves(1, flushResponseState)).toBe(1);
      expect([text(a), text(b)]).toEqual([CURRENT, NEWER]);
      expect(responseStatePersistPendingForTests()).toBe(false);
    });

    test("a link that moves right after the rename gets the save as well", async () => {
      const note = formatGuard.noteWrittenStoreFile;
      const spy = spyOn(formatGuard, "noteWrittenStoreFile").mockImplementationOnce((...args) => { repoint(); note(...args); });
      try {
        remember("resp_new");
        await flushResponseState();
        expect(spy).toHaveBeenCalledTimes(2);
      } finally { spy.mockRestore(); }
      expect(text(a)).toContain("resp_new");
      expect(text(b)).toContain("resp_new");
      expect(responseStatePersistMetricsForTests().dirtyCount).toBe(0);
    });

    test("a background save whose link moved is scheduled again", async () => {
      remember("resp_new");
      expect(await whileLinkMoves(1, runPendingResponseStatePersistForTests)).toBe(1);
      expect(responseStatePersistPendingForTests()).toBe(true);
      await flushResponseState();
      expect(text(b)).toContain("resp_new");
    });

    for (const [name, beside] of [["the link", () => link], ["its target", () => a]] as const) {
      test("a save publishes nothing while a newer journal lies beside " + name, async () => {
        writeFileSync(beside() + JOURNAL, NEWER_JOURNAL);
        expect(await save()).toBe("failed");
        expect(responseStateFormatRefusal()?.storeId).toBe("responses-state-delta");
        expect([text(a), text(beside() + JOURNAL)]).toEqual([CURRENT, NEWER_JOURNAL]);
      });
    }

    test("a save leaves neither the link nor its target to be read again", async () => {
      expect(await save()).toBe("stable");
      expectReadAgain([link, a], 0);
      writeFileSync(a, NEWER);
      expectReadAgain([link], 1);
      expect(await save()).toBe("failed");
      expect(text(a)).toBe(NEWER);
    });

    test("only the file that was written counts as read", () => {
      // The link leads to b by now, which holds what was written. That says nothing about a.
      repoint();
      formatGuard.noteWrittenStoreFile(link, Buffer.from(CURRENT), a);
      expectReadAgain([link], 0);
      expectReadAgain([a], 1);
    });

    test("a save still removes current journals at both places", async () => {
      for (const path of [link, a]) writeFileSync(path + JOURNAL, CURRENT_JOURNAL);
      expect(await save()).toBe("stable");
      expect(text(a)).toContain("resp_pending");
      expect([link, a].map(path => existsSync(path + JOURNAL))).toEqual([false, false]);
    });

    test("a start with a newer journal beside the link keeps everything in memory", async () => {
      writeFileSync(link + JOURNAL, NEWER_JOURNAL);
      rememberResponseState({ model: "test/model", input: "hello", store: false }, { id: "resp_new", output: [], status: "completed" }, undefined, { force: true });
      expect(responseStateFormatRefusal()?.storeId).toBe("responses-state-delta");
      await flushResponseState();
      expect([text(a), text(link + JOURNAL)]).toEqual([CURRENT, NEWER_JOURNAL]);
    });
  });

  describe("thought-signature-replay", () => {
    const { format } = stateStoreFormat("thought-signature-replay");
    const CURRENT = JSON.stringify({ version: format, entries: [] });
    const NEWER = JSON.stringify({ version: format + 1, entries: [], fromNewerBuild: true });
    const signature = "CiQAx-forward-format-signature-0123456789abcdef";
    const scope = { clientThreadId: "thread-a", current: {
      providerName: "google", providerDestinationIdentity: "dest", providerDestinationDurableIdentity: "dest-durable",
      adapterName: "google", modelId: "gemini-test", credentialIdentity: "cred", credentialDurableIdentity: "cred-durable",
    } };

    beforeEach(() => linkStore("thought-signature-replay.json", CURRENT));

    test("a save does not replace the file it started with once that is newer, although the link moved on", async () => {
      const { durable } = rememberThoughtSignatureForReplay("call-new", signature, scope);
      await untilTempFile();
      repoint();
      writeFileSync(a, NEWER);
      await durable;
      expect(thoughtSignatureReplayRefusalForTests()?.storeId).toBe("thought-signature-replay");
      expect([text(a), text(b)]).toEqual([NEWER, CURRENT]);
      expect(temps()).toEqual([]);
      expect(lookupReplayThoughtSignature("call-new", scope)).toBe(signature);
    });

    test("a save through a link that stays writes its target and keeps the link", async () => {
      await rememberThoughtSignatureForReplay("call-new", signature, scope).durable;
      expect(text(a)).toContain(signature);
      expectReadAgain([link, a], 0);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
    });
  });
});
